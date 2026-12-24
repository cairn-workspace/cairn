import {
  isDeprecatedPresetModel,
  type ProviderFailure,
  redactSecrets,
  type TeamProviderTestResult,
  teamProviderTestResultSchema,
  type UpstreamModelsResult,
  upstreamModelsResultSchema,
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
import { openProviderKey, type ProviderDeps } from './providers.js';
import {
  failureForStatus,
  fetchUpstreamModels,
  redactedUpstreamDetail,
} from './upstream-models.js';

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
          authHeader: row.authHeader,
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
        reason = probe.reason;
        failure =
          probe.failure === 'upstream' && httpStatus !== null && httpStatus >= 400
            ? failureForStatus(httpStatus)
            : httpStatus === null && probe.failure === 'upstream'
              ? 'network'
              : probe.failure;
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

export async function listUpstreamModels(
  deps: TestDeps,
  input: { teamId: string; id: string },
): Promise<UpstreamModelsResult> {
  const row = providerRow(deps, input.teamId, input.id);
  let apiKey: string | null;
  try {
    apiKey = await accessKey(deps, input.teamId, row.providerId);
  } catch {
    return { status: 'failed', failure: 'auth', httpStatus: null };
  }
  const options = { fetch: deps.fetch, timeoutMs: deps.timeoutMs ?? 10_000 };
  const listed = await fetchUpstreamModels({
    ...options,
    baseUrl: row.baseUrl,
    api: row.api,
    authHeader: row.authHeader,
    apiKey,
  });
  return upstreamModelsResultSchema.parse(
    listed.ok
      ? { status: 'ok', models: listed.models }
      : { status: 'failed', failure: listed.failure, httpStatus: listed.httpStatus },
  );
}
