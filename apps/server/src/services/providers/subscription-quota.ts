import type {
  AccountVendor,
  MachineAccountEntry,
  SecretBox,
  SubscriptionQuota,
  SubscriptionQuotaBalance,
  SubscriptionQuotaWindow,
} from '@cairn/shared';
import { and, eq, gte, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  machine,
  provider,
  session,
  tokenUsage,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import { CODEX_PROVIDER_ID } from '../coordinator/codex-login.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import { hasProviderUsageEndpoint, readProviderUsage } from './provider-usage.js';

const LEGACY_PROVIDER_KINDS: Readonly<Record<string, string>> = { codex: CODEX_PROVIDER_ID };

const SUBSCRIPTION_RUNTIME_TO_VENDOR: Readonly<Record<string, AccountVendor>> = {
  antigravity: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  codebuddy: 'codebuddy',
  codex: 'codex',
  devin: 'devin',
  doubao: 'doubao',
  'acp:doubao': 'doubao',
  opencode: 'opencode',
  cursor: 'cursor',
  qwen: 'qwen',
  kimi: 'kimi',
  'minimax-code': 'minimax-code',
  qoder: 'qoder',
  factory: 'factory',
};

function providerRow(deps: { db: Db }, teamId: string, kind: string, id: string) {
  const row = deps.db
    .select({
      providerId: provider.providerId,
      baseUrl: provider.baseUrl,
      cipher: provider.apiKeyCipher,
    })
    .from(provider)
    .where(and(eq(provider.id, id), eq(provider.teamId, teamId)))
    .get();
  if (row === undefined) return undefined;
  const expected = LEGACY_PROVIDER_KINDS[kind] ?? kind;
  return row.providerId === expected ? row : undefined;
}

function emailFromAccount(account: MachineAccountEntry): string | undefined {
  for (const raw of [account.identity, account.label]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.includes('@')) return trimmed;
  }
  return undefined;
}

function scoreRunnerAccount(
  account: MachineAccountEntry,
  isActive: boolean,
  lastSeenAt: number,
  now: number,
): number {
  let score = 0;
  if (now - lastSeenAt < 120_000) score += 1000;
  if (account.state === 'signed-in' || account.state === 'limited') score += 400;
  else if (account.state === 'unknown') score += 100;
  if (isActive) score += 200;
  if (emailFromAccount(account) !== undefined) score += 80;
  if (typeof account.plan === 'string' && account.plan.trim() !== '') score += 40;
  if ((account.usage?.windows.length ?? 0) > 0) score += 20;
  return score;
}

function runnerSubscriptionQuota(
  db: Db,
  teamId: string,
  runtimeId: string,
  now: number,
): SubscriptionQuota | null {
  const vendor = SUBSCRIPTION_RUNTIME_TO_VENDOR[runtimeId];
  if (vendor === undefined) return null;
  const rows = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();

  let best:
    | { row: typeof machine.$inferSelect; account: MachineAccountEntry; score: number }
    | undefined;

  for (const row of rows) {
    const slot = row.capabilities?.accounts?.[vendor];
    if (slot === undefined || slot.accounts.length === 0) continue;
    for (const account of slot.accounts) {
      const score = scoreRunnerAccount(
        account,
        slot.activeAccountId === account.id,
        row.lastSeenAt ?? 0,
        now,
      );
      if (
        best === undefined ||
        score > best.score ||
        (score === best.score && (row.lastSeenAt ?? 0) > (best.row.lastSeenAt ?? 0))
      ) {
        best = { row, account, score };
      }
    }
  }

  if (best === undefined) return null;

  const { row, account } = best;
  const observedAt =
    typeof account.usage?.updatedAt === 'number' && Number.isFinite(account.usage.updatedAt)
      ? Math.round(account.usage.updatedAt)
      : now;

  const windows: SubscriptionQuotaWindow[] = [];
  for (const w of account.usage?.windows ?? []) {
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const parsedReset =
      typeof w.resetsAt === 'string' && w.resetsAt.trim() !== ''
        ? Date.parse(w.resetsAt)
        : Number.NaN;
    windows.push({
      name: w.id ?? w.name,
      utilization: Math.max(0, Math.min(1, w.usedPercent / 100)),
      resetsAt: Number.isFinite(parsedReset) ? Math.round(parsedReset) : null,
      observedAt,
    });
  }

  const email = emailFromAccount(account);
  const activity = quotaActivity(db, teamId, runtimeId, now, account.id);

  return {
    source: windows.length > 0 ? 'vendor' : 'cairn',
    quotaStatus: windows.length > 0 ? 'available' : 'unavailable',
    account: {
      id: account.id,
      label: account.label,
      ...(email !== undefined ? { email } : {}),
      ...(typeof account.identity === 'string' && account.identity.trim() !== ''
        ? { identity: account.identity.trim() }
        : {}),
      ...(typeof account.plan === 'string' && account.plan.trim() !== ''
        ? { plan: account.plan.trim() }
        : {}),
      state: account.state,
      machineId: row.id,
      machineName: machineRowDisplayName(row),
    },
    windows,
    balances: [],
    activity,
  };
}

export function buildQuotaActivityQuery(
  db: Db,
  teamId: string,
  sevenDayCutoff: number,
  accountId?: string,
) {
  const normalizedAccountId = accountId?.trim() ?? '';
  return db
    .select({
      stepId: chiefTurnUsage.stepId,
      model: chiefTurnUsage.model,
      at: chiefTurnUsage.firstReportAt,
    })
    .from(chiefTurnUsage)
    .crossJoin(chiefThread)
    .where(
      and(
        eq(chiefThread.id, chiefTurnUsage.threadId),
        eq(chiefThread.teamId, teamId),
        gte(chiefTurnUsage.firstReportAt, sevenDayCutoff),
        ...(normalizedAccountId !== '' ? [eq(chiefTurnUsage.accountId, normalizedAccountId)] : []),
      ),
    );
}

function quotaActivity(
  db: Db,
  teamId: string,
  providerId: string | null,
  now: number,
  accountId?: string,
): SubscriptionQuota['activity'] {
  const hour = 3_600_000;
  const sevenDayCutoff = now - 7 * 24 * hour;
  const normalizedAccountId = accountId?.trim() ?? '';
  const turns = new Map<string, number>();
  if (normalizedAccountId !== '') {
    for (const row of buildQuotaActivityQuery(
      db,
      teamId,
      sevenDayCutoff,
      normalizedAccountId,
    ).all()) {
      turns.set(`chief:${row.stepId}`, Math.max(turns.get(`chief:${row.stepId}`) ?? 0, row.at));
    }
    const workerRows = db
      .select({
        sessionId: session.id,
        at: session.createdAt,
      })
      .from(tokenUsage)
      .innerJoin(session, eq(session.id, tokenUsage.buildId))
      .where(
        and(
          eq(session.teamId, teamId),
          eq(session.kind, 'worker'),
          eq(tokenUsage.accountId, normalizedAccountId),
          gte(session.createdAt, sevenDayCutoff),
        ),
      )
      .all();
    for (const row of workerRows) {
      const key = `worker:${row.sessionId}`;
      turns.set(key, Math.max(turns.get(key) ?? 0, row.at));
    }
  } else {
    const prefixes = providerId === null ? [] : [`${providerId}/`];
    if (prefixes.length > 0) {
      for (const row of buildQuotaActivityQuery(db, teamId, sevenDayCutoff).all()) {
        if (!prefixes.some((prefix) => row.model.startsWith(prefix))) continue;
        turns.set(row.stepId, Math.max(turns.get(row.stepId) ?? 0, row.at));
      }
    }
  }
  const times = [...turns.values()].filter((at) => at <= now && at >= sevenDayCutoff);
  return {
    fiveHour: {
      runs: times.filter((at) => at >= now - 5 * hour).length,
      limited: 0,
    },
    sevenDay: { runs: times.length, limited: 0 },
    resetsAt: null,
  };
}

export async function getSubscriptionQuota(
  deps: { db: Db; box: SecretBox; fetch: FetchLike },
  teamId: string,
  kind: string,
  id: string,
  signal: AbortSignal,
  now = Date.now(),
): Promise<SubscriptionQuota> {
  const { db } = deps;
  if (kind === 'subscription') {
    const runnerQuota = runnerSubscriptionQuota(db, teamId, id, now);
    if (runnerQuota !== null) return runnerQuota;
    throw notFound('subscription');
  }
  const account = providerRow(deps, teamId, kind, id);
  if (account === undefined) throw notFound('subscription');
  const activity = quotaActivity(db, teamId, account.providerId, now);
  if (account.cipher == null || !hasProviderUsageEndpoint(account.providerId)) {
    return { source: 'cairn', windows: [], balances: [], activity };
  }
  let apiKey: string;
  try {
    apiKey = deps.box.open(account.cipher);
  } catch {
    return { source: 'cairn', windows: [], balances: [], activity };
  }
  const usage = await readProviderUsage(
    { fetch: deps.fetch, signal, now },
    { providerId: account.providerId, baseUrl: account.baseUrl, apiKey },
  );
  const unchanged = providerStillHolds(deps, teamId, id, account.providerId, account.cipher);
  const windows = unchanged ? usage.windows : [];
  const balances: SubscriptionQuotaBalance[] = unchanged ? usage.balances : [];
  return {
    source: windows.length || balances.length ? 'vendor' : 'cairn',
    windows,
    balances,
    activity,
  };
}

function providerStillHolds(
  deps: { db: Db },
  teamId: string,
  id: string,
  providerId: string,
  cipher: string,
): boolean {
  return (
    deps.db
      .select({ id: provider.id })
      .from(provider)
      .where(
        and(
          eq(provider.id, id),
          eq(provider.teamId, teamId),
          eq(provider.providerId, providerId),
          eq(provider.apiKeyCipher, cipher),
        ),
      )
      .get() !== undefined
  );
}
