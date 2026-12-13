import {
  type AccountSwitchRunningSessionsMode,
  type AccountVendor,
  accountVendorSchema,
  type MachineAccountsCapabilities,
  type MachineCapabilities,
  parseStoredCapabilities,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { machine, session, team, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { oarWorkerDispatchOf } from '../routes-oar-streams.js';
import { noteManualAccountSelection } from './automatic-account-switch.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  resolveFollowupEpochRestartInTransaction,
} from './oar-worker-dispatch.js';
import { isServerHostMachineId, requireServerHostVendor } from './server-host-accounts.js';

export interface RunningVendorSession {
  readonly sessionId: string;
  readonly title: string;
  readonly busy: boolean;
  readonly movable: boolean;
  readonly reason?: string;
}

type SessionRuntime = (typeof session.$inferSelect)['runtime'];
type SessionStatus = (typeof session.$inferSelect)['status'];
const ACTIVE_WORKER_STATUSES: readonly SessionStatus[] = ['opening', 'active', 'warm_idle'];

export function parseAccountVendor(raw: string): AccountVendor {
  const parsed = accountVendorSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, `Unsupported account vendor: ${raw}`);
  }
  return parsed.data;
}

function requireActiveMachine(ctx: AppContext, teamId: string, machineId: string) {
  const row = ctx.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (!row) throw notFound(`machine ${machineId}`);
  return row;
}

function updateStoredAccounts(
  ctx: AppContext,
  row: typeof machine.$inferSelect,
  mutate: (caps: MachineCapabilities) => MachineCapabilities | null,
): void {
  const current = parseStoredCapabilities(row.capabilities);
  if (!current) return;
  const next = mutate(current);
  if (next === null) return;
  ctx.db.update(machine).set({ capabilities: next }).where(eq(machine.id, row.id)).run();
  ctx.hub.publish(row.teamId, () => ({
    type: 'machine_presence',
    machineId: row.id,
    online: row.online,
  }));
}

export function listRunningVendorSessions(
  ctx: AppContext,
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
): RunningVendorSession[] {
  const rows = ctx.db
    .select({
      id: session.id,
      status: session.status,
      runtime: session.runtime,
      title: todo.title,
    })
    .from(session)
    .leftJoin(todo, eq(todo.latestBuildId, session.id))
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.machineId, machineId),
        eq(session.kind, 'worker'),
        eq(session.runtime, vendor as SessionRuntime),
        inArray(session.status, [...ACTIVE_WORKER_STATUSES]),
      ),
    )
    .all();

  const online = ctx.machineHub.isConnected(machineId);
  return rows.map((row) => ({
    sessionId: row.id,
    title: row.title ?? row.id,
    busy: row.status !== 'warm_idle',
    movable: online,
    ...(!online ? { reason: 'Runner is offline' } : {}),
  }));
}

export async function getMachineAccountsSnapshot(
  ctx: AppContext,
  teamId: string,
  machineId: string,
): Promise<MachineAccountsCapabilities> {
  if (isServerHostMachineId(machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.snapshot();
  }
  const row = requireActiveMachine(ctx, teamId, machineId);
  return parseStoredCapabilities(row.capabilities)?.accounts ?? {};
}

export function setMachineVendorActiveAccount(
  ctx: AppContext,
  input: { teamId: string; machineId: string; vendor: AccountVendor; accountId: string },
): { ok: true; runningSessions: RunningVendorSession[] } {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.setActive(input.teamId, input.vendor, input.accountId);
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  const sent = ctx.machineHub.sendToMachine(row.id, {
    type: 'machine.account.set_active',
    vendor: input.vendor,
    accountId: input.accountId,
  });
  if (!sent) {
    throw new HttpError(409, 'Runner is offline.');
  }
  noteManualAccountSelection(input.teamId, row.id, input.vendor);

  updateStoredAccounts(ctx, row, (caps) => {
    const existingVendor = caps.accounts?.[input.vendor];
    if (!existingVendor) return null;
    if (!existingVendor.accounts.some((a) => a.id === input.accountId)) return null;
    return {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: {
          ...existingVendor,
          activeAccountId: input.accountId,
        },
      },
    };
  });

  const runningSessions = listRunningVendorSessions(ctx, input.teamId, row.id, input.vendor);

  const policy =
    (ctx.db
      .select({ policy: team.accountSwitchRunningSessions })
      .from(team)
      .where(eq(team.id, input.teamId))
      .get()?.policy as AccountSwitchRunningSessionsMode | undefined) ?? 'ask';

  if (policy === 'restart' && runningSessions.length > 0) {
    const movableIds = runningSessions.filter((s) => s.movable).map((s) => s.sessionId);
    if (movableIds.length > 0) {
      moveMachineVendorSessions(ctx, {
        teamId: input.teamId,
        machineId: row.id,
        vendor: input.vendor,
        sessionIds: movableIds,
      });
    }
  }

  return { ok: true, runningSessions };
}

export function moveMachineVendorSessions(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    sessionIds: readonly string[];
  },
): { ok: true; moved: string[]; skipped: string[] } {
  if (isServerHostMachineId(input.machineId)) {
    requireServerHostVendor(input.vendor);
    void ctx.oarCoordinatorSupervisor?.disposeAll();
    return { ok: true, moved: [], skipped: [...input.sessionIds] };
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  if (!ctx.machineHub.isConnected(row.id)) {
    throw new HttpError(409, 'Runner is offline.');
  }
  const dispatchDeps = oarWorkerDispatchOf(ctx);
  const moved: string[] = [];
  const skipped: string[] = [];

  for (const sessionId of input.sessionIds) {
    const s = ctx.db
      .select()
      .from(session)
      .where(
        and(
          eq(session.id, sessionId),
          eq(session.teamId, input.teamId),
          eq(session.machineId, row.id),
          eq(session.kind, 'worker'),
          eq(session.runtime, input.vendor as SessionRuntime),
        ),
      )
      .get();
    if (!s || !(ACTIVE_WORKER_STATUSES as readonly string[]).includes(s.status)) {
      skipped.push(sessionId);
      continue;
    }

    // Stop the old worker process so the next epoch spawns with the new active account env.
    if (s.status === 'warm_idle') {
      ctx.machineHub.sendToMachine(row.id, {
        type: 'oar.worker.dispose',
        sessionId: s.id,
        runEpoch: s.runEpoch,
      });
    } else {
      ctx.machineHub.sendToMachine(row.id, {
        type: 'oar.worker.abort',
        sessionId: s.id,
        runEpoch: s.runEpoch,
      });
    }

    const nextEpoch = s.runEpoch + 1;
    const priorMeta = dispatchDeps.store.readSessionMetadata(s.id);
    const activeAccountId = parseStoredCapabilities(row.capabilities)?.accounts?.[input.vendor]
      ?.activeAccountId;
    const linkedTodo = ctx.db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(eq(todo.latestBuildId, s.id))
      .get();
    const projectId = priorMeta?.projectId ?? linkedTodo?.projectId ?? null;
    const committed = ctx.db.transaction(
      () => {
        ctx.db
          .update(session)
          .set({
            status: 'opening',
            runEpoch: nextEpoch,
            closedAt: null,
            updatedAt: nowMs(),
          })
          .where(eq(session.id, s.id))
          .run();
        const epochRestart = resolveFollowupEpochRestartInTransaction(dispatchDeps, {
          sessionId: s.id,
          fromEpoch: s.runEpoch,
          nextEpoch,
        });
        const eventPlan = buildOarWorkerEventPlan(dispatchDeps, {
          sessionId: s.id,
          runtime: s.runtime,
          prompt: epochRestart?.prompt ?? 'Continue on the newly selected account.',
          runEpoch: nextEpoch,
          clientMessageId: epochRestart?.clientMessageId ?? newRecordId(),
          projectId,
          ...(typeof priorMeta?.model === 'string' ? { model: priorMeta.model } : {}),
          ...(typeof activeAccountId === 'string' && activeAccountId !== ''
            ? { accountId: activeAccountId }
            : {}),
          ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
        });
        return { epochRestart, eventPlan };
      },
      { behavior: 'immediate' },
    );
    emitFollowupEpochRestartUserEcho(dispatchDeps, {
      sessionId: s.id,
      runEpoch: s.runEpoch,
      restart: committed.epochRestart,
    });
    committed.eventPlan.recordMetadata();
    if (priorMeta?.prompt !== undefined) {
      const latestMeta = dispatchDeps.store.readSessionMetadata(s.id) ?? {};
      dispatchDeps.store.writeSessionMetadata(s.id, {
        ...latestMeta,
        prompt: priorMeta.prompt,
        ...(typeof activeAccountId === 'string' && activeAccountId !== ''
          ? { accountId: activeAccountId }
          : {}),
      });
    }
    ctx.machineHub.sendToMachine(row.id, committed.eventPlan.event);
    moved.push(sessionId);
  }

  return { ok: true, moved, skipped };
}

export function patchMachineVendorAccount(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    accountId: string;
    label?: string;
    paused?: boolean;
  },
): { ok: true } {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.patchAccount(input.teamId, input.vendor, input.accountId, {
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.paused !== undefined ? { paused: input.paused } : {}),
    });
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  const sent = ctx.machineHub.sendToMachine(row.id, {
    type: 'machine.account.patch',
    vendor: input.vendor,
    accountId: input.accountId,
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.paused !== undefined ? { paused: input.paused } : {}),
  });
  if (!sent) throw new HttpError(409, 'Runner is offline.');

  updateStoredAccounts(ctx, row, (caps) => {
    const existingVendor = caps.accounts?.[input.vendor];
    if (!existingVendor) return null;
    return {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: {
          ...existingVendor,
          accounts: existingVendor.accounts.map((acc) =>
            acc.id === input.accountId
              ? {
                  ...acc,
                  ...(input.label !== undefined ? { label: input.label } : {}),
                  ...(input.paused !== undefined ? { paused: input.paused } : {}),
                }
              : acc,
          ),
        },
      },
    };
  });
  return { ok: true };
}

export function reorderMachineVendorAccounts(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    accountIds: readonly string[];
  },
): { ok: true } {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.setOrder(input.teamId, input.vendor, input.accountIds);
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  const sent = ctx.machineHub.sendToMachine(row.id, {
    type: 'machine.account.order',
    vendor: input.vendor,
    accountIds: [...input.accountIds],
  });
  if (!sent) throw new HttpError(409, 'Runner is offline.');

  updateStoredAccounts(ctx, row, (caps) => {
    const existingVendor = caps.accounts?.[input.vendor];
    if (!existingVendor) return null;
    const byId = new Map(existingVendor.accounts.map((a) => [a.id, a]));
    const ordered: typeof existingVendor.accounts = [];
    for (const id of input.accountIds) {
      const found = byId.get(id);
      if (found) {
        ordered.push(found);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) ordered.push(rest);
    return {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: {
          ...existingVendor,
          accounts: ordered,
        },
      },
    };
  });
  return { ok: true };
}

export function deleteMachineVendorAccount(
  ctx: AppContext,
  input: { teamId: string; machineId: string; vendor: AccountVendor; accountId: string },
): { ok: true } {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.deleteAccount(input.teamId, input.vendor, input.accountId);
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  const sent = ctx.machineHub.sendToMachine(row.id, {
    type: 'machine.account.delete',
    vendor: input.vendor,
    accountId: input.accountId,
  });
  if (!sent) throw new HttpError(409, 'Runner is offline.');
  noteManualAccountSelection(input.teamId, row.id, input.vendor);

  updateStoredAccounts(ctx, row, (caps) => {
    const existingVendor = caps.accounts?.[input.vendor];
    if (!existingVendor) return null;
    const remaining = existingVendor.accounts.filter((a) => a.id !== input.accountId);
    const nextActive =
      existingVendor.activeAccountId === input.accountId
        ? (remaining[0]?.id ?? null)
        : existingVendor.activeAccountId;
    return {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: {
          ...existingVendor,
          activeAccountId: nextActive,
          accounts: remaining,
        },
      },
    };
  });
  return { ok: true };
}
