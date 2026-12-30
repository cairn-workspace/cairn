import {
  isDeprecatedPresetModel,
  type ProviderFailure,
  redactSecrets,
  type TeamProviderTestResult,
  teamProviderTestResultSchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { provider } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import {
  providerConfigurationFingerprint,
  providerCredentialId,
  publicProviderCompat,
} from './provider-configuration.js';
import { probeProvider } from './provider-probe.js';
import {
  normalizeProviderAuthHeader,
  openProviderKey,
  type ProviderDeps,
} from './provider-store.js';
import { failureForStatus, redactedUpstreamDetail } from './upstream-models.js';

const MODEL_TEST_WINDOW_MS = 10_000;

export class ProviderTestLimiter {
  private readonly hits = new Map<string, number>();

  take(key: string): void {
    const now = Date.now();
    for (const [other, at] of this.hits) {
      if (now - at >= MODEL_TEST_WINDOW_MS) this.hits.delete(other);
    }
    if (this.hits.has(key)) {
      throw new HttpError(
        429,
        redactSecrets('This model was just tested. Try again shortly.').value as string,
      );
    }
    this.hits.set(key, now);
  }
}

type TestDeps = ProviderDeps & {
  limiter?: ProviderTestLimiter;
  fetch: typeof globalThis.fetch;
  tokenFetch?: FetchLike;
  timeoutMs?: number;
};

function providerRow(deps: ProviderDeps, teamId: string, id: string) {
  const row = deps.db
    .select()
    .from(provider)
    .where(and(eq(provider.id, id), eq(provider.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(redactSecrets('provider').value as string);
  return row;
}

async function accessKey(
  deps: TestDeps,
  teamId: string,
  providerId: string,
): Promise<string | null> {
  return openProviderKey(deps, teamId, providerId)?.apiKey ?? null;
}

export function testedModel(
  models: readonly { id: string; cost?: { input: number; output: number } }[],
  requested: string | undefined,
): string | undefined {
  if (requested !== undefined) return requested;
  return [...models].sort(
    (a, b) =>
      (a.cost?.input ?? 0) + (a.cost?.output ?? 0) - ((b.cost?.input ?? 0) + (b.cost?.output ?? 0)),
  )[0]?.id;
}

export async function testProviderConnection(
  deps: TestDeps,
  input: { teamId: string; id: string; model?: string },
): Promise<TeamProviderTestResult> {
  const row = providerRow(deps, input.teamId, input.id);
  const activeModels = row.models.filter((m) => !isDeprecatedPresetModel(row.providerId, m.id));
  const credentialId = providerCredentialId(row);
  const model = testedModel(activeModels, input.model);
  deps.limiter?.take(`${row.id}\u0000${model ?? ''}`);
  let apiKey: string | null = null;
  let reason: string | null = null;
  let failure: ProviderFailure | null = null;
  let httpStatus: number | null = null;
  let errorBody: string | null = null;
  let latencyMs: number | null = null;
  try {
    const resolved = await accessKey(deps, input.teamId, row.providerId);
    const current = providerRow(deps, input.teamId, input.id);
    if (providerCredentialId(current) !== credentialId) {
      throw new Error('Provider credential changed during resolution');
    }
    apiKey = resolved;
    if (model === undefined) {
      failure = 'no-model';
      reason = 'No model is configured. Add a model and try again.';
    } else {
      const recording: typeof globalThis.fetch = async (url, init) => {
        const response = await deps.fetch(url, init);
        httpStatus = response.status;
        errorBody =
          response.status >= 400
            ? await response
                .clone()
                .text()
                .catch(() => null)
            : null;
        return response;
      };
      const started = performance.now();
      const probe = await probeProvider({
        config: {
          kind: 'http',
          providerId: row.providerId,
          label: row.label,
          baseUrl: row.baseUrl,
          api: row.api,
          authHeader: normalizeProviderAuthHeader(row),
          compat: publicProviderCompat(row.compat),
          models: activeModels,
        },
        apiKey,
        model,
        fetch: recording,
        timeoutMs: deps.timeoutMs ?? 10_000,
      });
      latencyMs = Math.round(performance.now() - started);
      if (probe !== null) {
        failure =
          probe.failure === 'upstream' && httpStatus !== null && httpStatus >= 400
            ? failureForStatus(httpStatus)
            : httpStatus === null && probe.failure === 'upstream'
              ? 'network'
              : probe.failure;
        reason = actionableProviderFailureReason({
          providerId: row.providerId,
          baseUrl: row.baseUrl,
          httpStatus,
          detail: errorBody,
          fallback: probe.reason,
        });
      }
    }
  } catch {
    failure = 'network';
    reason = 'The connection test could not finish. Check the connection settings and try again.';
  }
  const secrets = apiKey === null ? [] : [apiKey];
  const scrubbedReason = redactSecrets(reason, secrets).value;
  return teamProviderTestResultSchema.parse({
    configurationFingerprint: providerConfigurationFingerprint(row, credentialId),
    status: redactSecrets(reason === null ? 'ok' : 'failed').value,
    reason:
      typeof scrubbedReason === 'string'
        ? scrubbedReason.replace(/\s+/g, ' ').trim().slice(0, 300)
        : null,
    failure,
    httpStatus: failure === null ? null : httpStatus,
    detail:
      failure === null || errorBody === null ? null : redactedUpstreamDetail(errorBody, secrets),
    latencyMs: failure === null ? latencyMs : null,
  });
}

export function actionableProviderFailureReason(input: {
  providerId: string;
  baseUrl: string;
  httpStatus: number | null;
  detail: string | null;
  fallback: string;
}): string {
  const detailText = (input.detail ?? '').toLowerCase();
  let baseHost = '';
  try {
    baseHost = new URL(input.baseUrl).hostname.toLowerCase();
  } catch {
    baseHost = '';
  }
  const hasDomain = (host: string, domain: string): boolean =>
    host === domain || host.endsWith(`.${domain}`);
  const isMiniMaxCn = input.providerId === 'minimax-cn' || hasDomain(baseHost, 'minimaxi.com');
  const isMiniMaxIntl =
    !isMiniMaxCn && (input.providerId === 'minimax' || hasDomain(baseHost, 'minimax.io'));
  const isInsufficientBalance =
    input.httpStatus === 402 ||
    /insufficient balance|\b1008\b|insufficient_quota/i.test(detailText);
  if (isInsufficientBalance) {
    if (isMiniMaxCn || isMiniMaxIntl) {
      return 'MiniMax rejected the request with insufficient balance (1008). Check your account balance or switch between MiniMax CN (China / Coding Plan, api.minimaxi.com) and MiniMax (International, api.minimax.io) to match your key plan.';
    }
    return 'Provider account has insufficient balance or quota (402). Check your billing plan and credits.';
  }
  const isInvalidKey =
    input.httpStatus === 401 ||
    /invalid api key|authentication_error|invalid x-api-key|unauthorized/i.test(detailText);
  if (isInvalidKey) {
    if (isMiniMaxCn) {
      return 'Invalid MiniMax CN API key (401). Confirm you are using a China / Coding Plan key for api.minimaxi.com (international keys belong on MiniMax / api.minimax.io) with x-api-key auth.';
    }
    if (isMiniMaxIntl) {
      return 'Invalid MiniMax API key (401). Confirm you are using an international key for api.minimax.io (China / Coding Plan keys belong on MiniMax CN / api.minimaxi.com) with x-api-key auth.';
    }
    return 'The provider rejected the API key (HTTP 401). Check your API key, endpoint URL, and auth header mode.';
  }
  return input.fallback;
}
