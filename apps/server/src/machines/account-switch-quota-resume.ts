import type { AccountVendor } from '@cairn/shared';
import { and, eq, notInArray } from 'drizzle-orm';
import { session } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import {
  oarStreamStoreOf,
  quotaWaitDispatchPorts,
} from '../services/oar/oar-worker-dispatch-context.js';
import {
  type QuotaWaitDeps,
  quotaWaitForSession,
  reconcileTeamLiveRunnerQuotaStates,
  releaseOarQuotaWaitForHandoff,
} from '../services/providers/quota-wait.js';
import type { AppContext } from '../system/context.js';

type SessionRuntime = (typeof session.$inferSelect)['runtime'];
const TERMINAL_STATUSES = ['completed', 'disposed', 'interrupted'] as const;

function quotaDepsOf(ctx: AppContext): QuotaWaitDeps {
  return {
    db: ctx.db,
    hub: ctx.hub,
    store: oarStreamStoreOf(ctx),
    user: ctx.user,
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    ...quotaWaitDispatchPorts(ctx),
  };
}

export function sessionHasActiveQuotaWait(ctx: AppContext, sessionId: string): boolean {
  return quotaWaitForSession({ db: ctx.db }, sessionId) !== null;
}

export function clearQuotaWaitOnManualAccountSwitch(ctx: AppContext, sessionId: string): boolean {
  return releaseOarQuotaWaitForHandoff(quotaDepsOf(ctx), sessionId);
}

export async function resumeQuotaWaitSessionsOnAccountSwitch(
  ctx: AppContext,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly accountId: string;
    readonly switchSession: (sessionId: string) => Promise<unknown>;
  },
): Promise<string[]> {
  reconcileTeamLiveRunnerQuotaStates(ctx.db, input.teamId, nowMs());
  const candidates = ctx.db
    .select({ id: session.id, status: session.status })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.machineId, input.machineId),
        eq(session.kind, 'worker'),
        eq(session.runtime, input.vendor as SessionRuntime),
        notInArray(session.status, [...TERMINAL_STATUSES]),
      ),
    )
    .all();

  const resumed: string[] = [];
  for (const row of candidates) {
    const waiting = row.status === 'rate_limited' || sessionHasActiveQuotaWait(ctx, row.id);
    if (!waiting) continue;
    try {
      await input.switchSession(row.id);
      resumed.push(row.id);
    } catch {}
  }
  return resumed;
}
