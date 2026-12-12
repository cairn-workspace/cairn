import type {
  ClaudeRateLimitNotice,
  ClaudeRateLimitWindow,
  ClaudeSubscription,
  ClaudeSubscriptionListEntry,
  ClaudeSubscriptionModel,
  ClaudeSubscriptionQuotaWindow,
  ClaudeSubscriptionVerifyResult,
  CreateClaudeSubscription,
  PatchClaudeSubscription,
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  UpstreamModelsResult,
} from '@cairn/shared';
import {
  applyClaudeRateLimit,
  CLAUDE_MODEL_ID_PATTERN,
  CLAUDE_RATE_LIMIT_UNSPECIFIED,
  canonicalClaudeModels,
  claudeRateBlock,
  DEFAULT_CLAUDE_CODE_MODELS,
  extractJwtAccountName,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { claudeSubscription, machine } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  CLAUDE_CHECK_COMMAND,
  CLAUDE_MODEL_TEST_COMMAND,
  fetchClaudeAccountName,
  fetchClaudeUsageWindows,
  probeClaudeQuota,
  probeClaudeSubscriptionModel,
  verifyClaudeSubscription,
} from './claude-subscription-verification.js';
import {
  buildTokenPatchChanges,
  CliSubscriptionService,
  fetchTokenUpstreamModels,
  verifyTokenCredentials,
} from './cli-subscriptions.js';
import { timedCheck } from './subscription-check.js';
import {
  assertLabelHidesToken,
  claimRateWindow,
  hasFreshQuotaObservation,
  isActiveQuotaWindow,
} from './subscription-helpers.js';
import { modelTurnFailure } from './subscription-model-turn.js';
import { fetchAnthropicOAuthModels } from './upstream-models.js';

type Deps = { db: Db; box: SecretBox };
type UpstreamDeps = Deps & { fetch?: typeof globalThis.fetch; timeoutMs?: number };

const UPSTREAM_TIMEOUT_MS = 10_000;

function savedModels(models: ClaudeSubscriptionModel[] | null): ClaudeSubscriptionModel[] | null {
  if (models === null) return null;
  return canonicalClaudeModels(models.filter((model) => CLAUDE_MODEL_ID_PATTERN.test(model.id)));
}
type Row = typeof claudeSubscription.$inferSelect;

const modelTestWindows = new WeakMap<Db, Map<string, number>>();

function toRecord(row: Row): ClaudeSubscription {
  return {
    id: row.id,
    kind: 'claude-subscription',
    label: row.label,
    accountName: row.accountName ?? null,
    expiresAt: row.expiresAt,
    enabled: row.enabledAt !== null,
    enabledAt: row.enabledAt,
    models: savedModels(row.models),
    createdAt: row.createdAt,
  };
}

async function persistClaudeAccountName(
  deps: UpstreamDeps,
  row: Pick<Row, 'id' | 'tokenCipher' | 'accountName'>,
  token: string,
): Promise<void> {
  if (row.accountName !== null) return;
  const accountName = await fetchClaudeAccountName(token, {
    fetch: deps.fetch,
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  });
  if (accountName === null) return;
  deps.db
    .update(claudeSubscription)
    .set({ accountName })
    .where(
      and(eq(claudeSubscription.id, row.id), eq(claudeSubscription.tokenCipher, row.tokenCipher)),
    )
    .run();
}

const subscriptions = new CliSubscriptionService<Row, ClaudeSubscription>({
  table: claudeSubscription,
  notFoundLabel: 'Claude subscription connection',
  toRecord,
});

export function updateClaudeSubscription(
  deps: Deps,
  teamId: string,
  id: string,
  patch: PatchClaudeSubscription,
): ClaudeSubscription {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const nextToken = patch.token ?? deps.box.open(row.tokenCipher);
  const effectiveLabel = patch.label ?? row.label;
  assertLabelHidesToken(effectiveLabel, nextToken);
  if (
    patch.models?.some((model) => model.id.includes(nextToken) || model.name.includes(nextToken))
  ) {
    throw new HttpError(400, 'Model names must not contain the token');
  }
  const existingModels = savedModels(row.models);
  if (
    patch.token !== undefined &&
    existingModels?.some((model) => model.id.includes(nextToken) || model.name.includes(nextToken))
  ) {
    throw new HttpError(400, 'Model names must not contain the token');
  }
  const models =
    patch.models === undefined || patch.models === null
      ? patch.models
      : canonicalClaudeModels(patch.models);
  const changes = buildTokenPatchChanges({
    box: deps.box,
    label: patch.label,
    models,
    token: patch.token,
    expiresAt: patch.expiresAt,
    defaultExpiresOnTokenChange: null,
    accountNameOnTokenChange: extractJwtAccountName,
    clearQuotaOnTokenChange: true,
  });
  subscriptions.updateRow(deps.db, teamId, id, changes);
  return toRecord({ ...row, ...changes });
}

export async function claudeSubscriptionUpstreamModels(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<UpstreamModelsResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const fallback = (failure: ProviderFailure, httpStatus: number | null): UpstreamModelsResult => ({
    status: 'fallback',
    failure,
    httpStatus,
    models: DEFAULT_CLAUDE_CODE_MODELS.map(({ id, name }) => ({ id, name })),
  });
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return fallback('auth', null);
  return fetchTokenUpstreamModels(
    deps.box,
    row.tokenCipher,
    (oauthToken) =>
      fetchAnthropicOAuthModels({
        oauthToken,
        fetch: deps.fetch ?? globalThis.fetch,
        timeoutMs: deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS,
      }),
    fallback,
  );
}

export function enabledClaudeSubscriptionModels(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): ClaudeSubscriptionModel[] | null {
  return savedModels(subscriptions.activeRow(deps.db, teamId)?.models ?? null);
}

export async function enableClaudeSubscription(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<ClaudeSubscription> {
  return subscriptions.enable(deps.db, teamId, id, {
    verify: (target) =>
      verifyTokenCredentials(
        deps.box,
        target.tokenCipher,
        (token) =>
          verifyClaudeSubscription(token, {
            fetch: deps.fetch,
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          }),
        (token) => persistClaudeAccountName(deps, target, token),
      ),
    onEnableInTx: (tx) => {
      tx.update(machine).set({ claudeRateLimits: null }).where(eq(machine.teamId, teamId)).run();
      return undefined;
    },
  });
}

export function disableClaudeSubscription(
  deps: Deps,
  teamId: string,
  id: string,
): ClaudeSubscription {
  return subscriptions.disable(deps.db, teamId, id);
}

export function claudeQuotaWindow(
  window: ClaudeRateLimitWindow,
  now: number,
): ClaudeSubscriptionQuotaWindow | null {
  if (window.utilization === null || !isActiveQuotaWindow(window, now)) return null;
  return {
    name: window.subscription,
    utilization: window.utilization,
    resetsAt: window.resetsAt,
    observedAt: window.reportedAt,
  };
}

export function listClaudeSubscriptions(deps: Deps, teamId: string): ClaudeSubscriptionListEntry[] {
  return subscriptions.listEntries(deps.db, teamId, (row, now) => {
    const stored = row.quotaWindows ?? [];
    const block = claudeRateBlock(stored, now);
    return {
      windows: stored
        .map((window) => claudeQuotaWindow(window, now))
        .filter((window) => window !== null),
      ...(block !== null ? { state: 'exhausted' as const, cooldownUntil: block.until } : {}),
    };
  });
}

export const CLAUDE_QUOTA_REFRESH_MS = 60_000;
export const CLAUDE_QUOTA_OBSERVED_MS = 10 * 60_000;

const usageEndpointRefusals = new WeakMap<Db, Set<string>>();

function observedFresh(row: Row, now: number): boolean {
  return hasFreshQuotaObservation(
    row.quotaWindows,
    (window) => window.reportedAt,
    now,
    CLAUDE_QUOTA_OBSERVED_MS,
  );
}

export function recordClaudeQuotaNotices(
  deps: Deps,
  teamId: string,
  subscriptionId: string,
  notices: readonly ClaudeRateLimitNotice[],
): void {
  if (notices.length === 0) return;
  const current = subscriptions.row(deps.db, teamId, subscriptionId);
  if (current === undefined) return;
  const windows = notices.reduce(
    (stored, notice) => applyClaudeRateLimit(stored, notice, nowMs()),
    current.quotaWindows ?? [],
  );
  const named = notices.some((notice) => notice.rateLimitType !== undefined);
  deps.db
    .update(claudeSubscription)
    .set({
      quotaWindows: named
        ? windows.filter(
            (window) =>
              window.subscription !== CLAUDE_RATE_LIMIT_UNSPECIFIED || window.status !== 'rejected',
          )
        : windows,
    })
    .where(eq(claudeSubscription.id, subscriptionId))
    .run();
}

export function claudeSubscriptionIdForToken(
  deps: Deps,
  teamId: string,
  token: string,
): string | null {
  const now = nowMs();
  const rows = deps.db
    .select({
      id: claudeSubscription.id,
      tokenCipher: claudeSubscription.tokenCipher,
      expiresAt: claudeSubscription.expiresAt,
    })
    .from(claudeSubscription)
    .where(eq(claudeSubscription.teamId, teamId))
    .all();
  for (const row of rows) {
    if (row.expiresAt !== null && row.expiresAt <= now) continue;
    try {
      if (deps.box.open(row.tokenCipher) === token) return row.id;
    } catch {}
  }
  return null;
}

function probeCandidates(saved: string[], listed: string[]): string[] {
  const unique = [...new Set([...saved, ...listed])];
  const haiku = unique.filter((id) => /haiku/i.test(id));
  return [...haiku, ...unique.filter((id) => !/haiku/i.test(id))].slice(0, 3);
}

async function probeAndStoreQuota(deps: UpstreamDeps, row: Row): Promise<void> {
  let token: string;
  try {
    token = deps.box.open(row.tokenCipher);
  } catch {
    return;
  }
  const options = { fetch: deps.fetch, timeoutMs: deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS };
  const refused = usageEndpointRefusals.get(deps.db) ?? new Set<string>();
  usageEndpointRefusals.set(deps.db, refused);
  let notices: ClaudeRateLimitNotice[] | null = null;
  if (!refused.has(row.id)) {
    const usage = await fetchClaudeUsageWindows(token, options);
    if (usage.status === 'ok') notices = usage.notices;
    else if (usage.status === 'unsupported') refused.add(row.id);
  }
  if (notices === null) {
    const current = subscriptions.row(deps.db, row.teamId, row.id);
    const observed = (current?.quotaWindows ?? []).some(
      (window) => nowMs() - window.reportedAt < CLAUDE_QUOTA_OBSERVED_MS,
    );
    if (!observed) {
      const listed = await fetchAnthropicOAuthModels({
        oauthToken: token,
        fetch: options.fetch ?? globalThis.fetch,
        timeoutMs: options.timeoutMs,
      })
        .then((result) => (result.ok ? result.models.map((entry) => entry.id) : []))
        .catch(() => []);
      const saved = (savedModels(row.models) ?? []).map((entry) => entry.id);
      let refusedAll = false;
      for (const candidate of probeCandidates(saved, listed)) {
        const probe = await probeClaudeQuota(token, candidate, options);
        if (probe.notices.length > 0) {
          notices = probe.notices;
          break;
        }
        if (probe.status === 429) {
          refusedAll = true;
          continue;
        }
        break;
      }
      if (notices === null && refusedAll) notices = [{ status: 'rejected' }];
    }
  }
  if (notices === null || notices.length === 0) return;
  recordClaudeQuotaNotices(deps, row.teamId, row.id, notices);
}

export async function refreshClaudeQuota(
  deps: UpstreamDeps,
  teamId: string,
): Promise<ClaudeSubscriptionListEntry[]> {
  return subscriptions.refreshQuota(deps.db, teamId, {
    refreshMs: CLAUDE_QUOTA_REFRESH_MS,
    isFresh: observedFresh,
    probe: (row) => probeAndStoreQuota(deps, row),
    list: () => listClaudeSubscriptions(deps, teamId),
  });
}

export function createClaudeSubscription(
  deps: Deps,
  teamId: string,
  body: CreateClaudeSubscription,
): ClaudeSubscription {
  return subscriptions.createTokenSubscription(deps.db, deps.box, teamId, body, {
    quotaWindows: null,
    models: null,
  });
}

export async function verifySubscriptionConnection(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
): Promise<ClaudeSubscriptionVerifyResult> {
  return subscriptions.verify(deps.db, teamId, id, {
    command: CLAUDE_CHECK_COMMAND,
    via: 'api',
    run: (row) =>
      verifyTokenCredentials(
        deps.box,
        row.tokenCipher,
        (token) =>
          verifyClaudeSubscription(token, {
            fetch: deps.fetch,
            ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          }),
        (token) => persistClaudeAccountName(deps, row, token),
      ),
  });
}

const TEST_FAILURE: Record<
  NonNullable<ClaudeSubscriptionVerifyResult['reason']>,
  ProviderFailure
> = {
  auth: 'auth',
  timeout: 'timeout',
  quota: 'rate-limit',
  unavailable: 'upstream',
  failed: 'upstream',
};

export async function testClaudeSubscriptionModel(
  deps: UpstreamDeps,
  teamId: string,
  id: string,
  model: string,
): Promise<ProviderTestResult> {
  const prepared = subscriptions.prepareModelTest(deps.db, teamId, id);
  if (!prepared.ok) return prepared.result;
  const row = prepared.row;
  const known = await claudeSubscriptionUpstreamModels(deps, teamId, id);
  if (known.status === 'failed' || !known.models.some((entry) => entry.id === model)) {
    throw new HttpError(400, 'Unknown model for this subscription');
  }
  claimRateWindow(modelTestWindows, deps.db, `${row.id}:${model}`, 'tests of this model', 30_000);
  const result = await timedCheck(
    () =>
      verifyTokenCredentials(deps.box, row.tokenCipher, (token) =>
        probeClaudeSubscriptionModel(token, model, {
          fetch: deps.fetch,
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        }),
      ),
    { check: 'model-request', command: CLAUDE_MODEL_TEST_COMMAND, via: 'api', model },
  );
  return result.ok
    ? {
        status: 'ok',
        reason: null,
        failure: null,
        httpStatus: null,
        detail: null,
        latencyMs: result.check.durationMs,
      }
    : modelTurnFailure(TEST_FAILURE[result.reason ?? 'failed'], result.reason ?? 'failed');
}

export function openClaudeSubscription(
  deps: Deps,
  teamId: string,
  provider: string | null | undefined,
  boundSubscriptionId: string | null | undefined,
): string | undefined {
  return subscriptions.openBoundToken(
    deps.db,
    deps.box,
    teamId,
    provider,
    'claude-code',
    boundSubscriptionId,
  );
}

export function enabledSubscriptionId(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): string | null {
  return subscriptions.enabledId(deps.db, teamId);
}

export function hasActiveClaudeSubscription(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
): boolean {
  return subscriptions.hasActive(deps.db, teamId);
}

export function deleteClaudeSubscription(deps: { db: Db }, teamId: string, id: string): boolean {
  return subscriptions.delete(deps.db, teamId, id);
}
