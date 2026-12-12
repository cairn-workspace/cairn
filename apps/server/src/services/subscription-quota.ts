import type {
  SecretBox,
  SubscriptionQuota,
  SubscriptionQuotaBalance,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { CODEX_PROVIDER_ID } from '../coordinator/codex-login.js';
import type { Db } from '../db/client.js';
import { chiefThread, chiefTurnUsage, provider } from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { hasProviderUsageEndpoint, readProviderUsage } from './provider-usage.js';

const LEGACY_PROVIDER_KINDS: Readonly<Record<string, string>> = { codex: CODEX_PROVIDER_ID };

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

function quotaActivity(
  db: Db,
  teamId: string,
  providerId: string | null,
  now: number,
): SubscriptionQuota['activity'] {
  const hour = 3_600_000;
  const prefixes = providerId === null ? [] : [`${providerId}/`];
  const turns = new Map<string, number>();
  if (prefixes.length > 0) {
    for (const row of db
      .select({
        stepId: chiefTurnUsage.stepId,
        model: chiefTurnUsage.model,
        at: chiefTurnUsage.firstReportAt,
      })
      .from(chiefTurnUsage)
      .innerJoin(chiefThread, eq(chiefThread.id, chiefTurnUsage.threadId))
      .where(eq(chiefThread.teamId, teamId))
      .all()) {
      if (!prefixes.some((prefix) => row.model.startsWith(prefix))) continue;
      turns.set(row.stepId, Math.max(turns.get(row.stepId) ?? 0, row.at));
    }
  }
  const times = [...turns.values()].filter((at) => at <= now && at >= now - 7 * 24 * hour);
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
