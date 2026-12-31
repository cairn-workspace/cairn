import {
  ACCOUNT_CHANGE_ERRORS,
  ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL,
  ACCOUNT_SWITCH_EVENT,
  type AccountRoutingMode,
  type AccountSwitchRunningSessionsMode,
  type AccountVendor,
  accountIdentityKey,
  accountVendorSchema,
  type MachineAccountsCapabilities,
  type MachineCapabilities,
  parseStoredCapabilities,
  runnerProtocolOf,
  SSE_EVENT_TYPES,
  SYSTEM_INPUT,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { cleanupRemovedAccountRoutingState } from '../accounts/providers/account-circuit-breaker.js';
import { noteAccountRemovedFromRunner } from '../accounts/providers/account-sync.js';
import {
  accountVendorOfHarnessRuntime,
  noteManualAccountSelection,
  withOarSessionAccount,
} from '../accounts/providers/automatic-account-switch.js';
import { appendAccountSwitchStreamRecord } from '../accounts/providers/automatic-account-switch-records.js';
import { machine, session, team, todo } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import { bindTeamThreadsToAccount } from '../runtime/coordinator/thread-account.js';
import { handoffOarSession } from '../runtime/oar/oar-session-handoff.js';
import {
  buildOarWorkerEventPlan,
  emitFollowupEpochRestartUserEcho,
  resolveFollowupEpochRestartInTransaction,
  runnerRef,
} from '../runtime/oar/oar-worker-dispatch.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../runtime/oar/oar-worker-dispatch-context.js';
import { writeSessionStatus } from '../runtime/oar/session-writers.js';
import type { AppContext } from '../system/context.js';
import type { MachinePresenceFacet } from '../system/events.js';
import {
  clearQuotaWaitOnManualAccountSwitch,
  resumeQuotaWaitSessionsOnAccountSwitch,
  sessionHasActiveQuotaWait,
} from './account-switch-quota-resume.js';
import { machineRowDisplayName } from './machine-display.js';
import {
  type RunnerAccountChangeEvent,
  requestRunnerAccountChange,
} from './runner-account-changes.js';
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

async function changeAccountsOnRunner(
  ctx: AppContext,
  row: typeof machine.$inferSelect,
  event: RunnerAccountChangeEvent,
): Promise<typeof machine.$inferSelect> {
  if (
    runnerProtocolOf(parseStoredCapabilities(row.capabilities)) <
    ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL
  ) {
    throw new HttpError(
      409,
      'Update Cairn on this runner before changing its accounts.',
      ACCOUNT_CHANGE_ERRORS.runnerOutdated,
    );
  }
  const outcome = await requestRunnerAccountChange(ctx.machineHub, row.id, event);
  if (outcome.status === 'offline') throw new HttpError(409, 'Runner is offline.');
  if (outcome.status === 'unconfirmed') {
    throw new HttpError(
      409,
      'The runner did not confirm the change.',
      ACCOUNT_CHANGE_ERRORS.unconfirmed,
    );
  }
  if (outcome.status === 'refused') {
    throw new HttpError(
      409,
      outcome.detail,
      outcome.refusal === 'still-signed-in'
        ? ACCOUNT_CHANGE_ERRORS.stillSignedIn
        : ACCOUNT_CHANGE_ERRORS.notApplied,
    );
  }
  return ctx.db.select().from(machine).where(eq(machine.id, row.id)).get() ?? row;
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
    type: SSE_EVENT_TYPES.machinePresence,
    machineId: row.id,
    online: row.online,
    facets: ['accounts'] satisfies MachinePresenceFacet[],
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
        inArray(session.status, [...ACTIVE_WORKER_STATUSES, 'rate_limited']),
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

export function refreshRunnerLogins(ctx: AppContext, teamId: string): { asked: number } {
  const rows = ctx.db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();
  const asked = rows.filter((row) =>
    ctx.machineHub.sendToMachine(row.id, { type: 'machine.accounts.refresh' }),
  ).length;
  return { asked };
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

function rawAccountDetail(
  capabilities: unknown,
  vendor: AccountVendor,
  accountId: string,
): string | undefined {
  if (typeof capabilities !== 'object' || capabilities === null || !('accounts' in capabilities)) {
    return undefined;
  }
  const accountsMap = capabilities.accounts;
  if (typeof accountsMap !== 'object' || accountsMap === null || !(vendor in accountsMap)) {
    return undefined;
  }
  const vendorState = (accountsMap as Record<string, unknown>)[vendor];
  if (typeof vendorState !== 'object' || vendorState === null || !('accounts' in vendorState)) {
    return undefined;
  }
  const entries = (vendorState as { accounts?: unknown }).accounts;
  if (!Array.isArray(entries)) return undefined;
  const match = entries.find(
    (item): item is { id?: unknown; detail?: unknown } =>
      typeof item === 'object' && item !== null && 'id' in item && item.id === accountId,
  );
  return typeof match?.detail === 'string' && match.detail.trim() !== ''
    ? match.detail.trim()
    : undefined;
}

export async function setMachineVendorActiveAccount(
  ctx: AppContext,
  input: { teamId: string; machineId: string; vendor: AccountVendor; accountId: string },
): Promise<{ ok: true; runningSessions: RunningVendorSession[] }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.setActive(input.teamId, input.vendor, input.accountId);
  }
  const target = requireActiveMachine(ctx, input.teamId, input.machineId);
  const storedAccount = parseStoredCapabilities(target.capabilities)?.accounts?.[
    input.vendor
  ]?.accounts.find((a) => a.id === input.accountId);
  if (storedAccount !== undefined) {
    const detail = rawAccountDetail(target.capabilities, input.vendor, input.accountId);
    const suffix = detail !== undefined ? `: ${detail}` : '';
    if (storedAccount.paused) {
      throw new HttpError(
        409,
        `Cannot switch to paused account ${storedAccount.label}${suffix}. Resume it first.`,
      );
    }
    if (
      storedAccount.state === 'signed-out' ||
      storedAccount.state === 'expired' ||
      storedAccount.state === 'unknown'
    ) {
      const stateReason =
        storedAccount.state === 'signed-out'
          ? 'is signed out'
          : storedAccount.state === 'expired'
            ? 'has expired'
            : 'could not be verified';
      throw new HttpError(
        409,
        `Cannot switch to account ${storedAccount.label} because it ${stateReason}${suffix}. Re-authenticate or remove it before switching.`,
      );
    }
  }
  noteManualAccountSelection(input.teamId, target.id, input.vendor);
  const row = await changeAccountsOnRunner(ctx, target, {
    type: 'machine.account.set_active',
    vendor: input.vendor,
    accountId: input.accountId,
  });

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

  bindTeamThreadsToAccount(
    { db: ctx.db, store: oarStreamStoreOf(ctx) },
    { teamId: input.teamId, vendor: input.vendor, accountId: input.accountId },
  );

  await resumeQuotaWaitSessionsOnAccountSwitch(ctx, {
    teamId: input.teamId,
    machineId: row.id,
    vendor: input.vendor,
    accountId: input.accountId,
    switchSession: (sessionId) =>
      switchOarSessionAccount(ctx, {
        teamId: input.teamId,
        sessionId,
        accountId: input.accountId,
      }),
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
      await moveMachineVendorSessions(ctx, {
        teamId: input.teamId,
        machineId: row.id,
        vendor: input.vendor,
        sessionIds: movableIds,
      });
    }
  }

  return { ok: true, runningSessions };
}

export async function moveMachineVendorSessions(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    sessionIds: readonly string[];
  },
): Promise<{ ok: true; moved: string[]; skipped: string[] }> {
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
    if (s?.status === 'rate_limited') {
      const activeAccount = parseStoredCapabilities(row.capabilities)?.accounts?.[input.vendor]
        ?.activeAccountId;
      if (typeof activeAccount === 'string' && activeAccount !== '') {
        try {
          const switched = await switchOarSessionAccount(ctx, {
            teamId: input.teamId,
            sessionId: s.id,
            accountId: activeAccount,
          });
          if (switched.restarted) {
            moved.push(sessionId);
          } else {
            skipped.push(sessionId);
          }
        } catch {
          skipped.push(sessionId);
        }
        continue;
      }
    }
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
    const vendorAccounts = parseStoredCapabilities(row.capabilities)?.accounts?.[input.vendor];
    const activeAccountId = vendorAccounts?.activeAccountId;
    const fromAccountId = priorMeta?.accountId?.trim() || activeAccountId || '';
    const linkedTodo = ctx.db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(eq(todo.latestBuildId, s.id))
      .get();
    const projectId = priorMeta?.projectId ?? linkedTodo?.projectId ?? null;
    if (fromAccountId && typeof activeAccountId === 'string' && activeAccountId !== '') {
      const fromLabel =
        vendorAccounts?.accounts.find((a) => a.id === fromAccountId)?.label || fromAccountId;
      const toLabel =
        vendorAccounts?.accounts.find((a) => a.id === activeAccountId)?.label || activeAccountId;
      try {
        await appendAccountSwitchStreamRecord(dispatchDeps.store, s.id, s.runEpoch, {
          event: ACCOUNT_SWITCH_EVENT,
          state: 'switched',
          vendor: input.vendor,
          fromAccountId,
          toAccountId: activeAccountId,
          fromLabel,
          toLabel,
          machineName: machineRowDisplayName(row),
          automatic: false,
        });
      } catch (err) {
        ctx.logger?.warn({ err, sessionId: s.id }, 'failed to append account_switch stream record');
      }
    }
    const committed = ctx.db.transaction(
      () => {
        const claimed = writeSessionStatus(ctx.db, {
          sessionId: s.id,
          status: 'opening',
          expectedRunEpoch: s.runEpoch,
          excludedFromStatuses: ['disposed', 'stopping'],
          closedAt: null,
          extra: { runEpoch: nextEpoch },
        });
        if (claimed !== 1) return null;
        const epochRestart = resolveFollowupEpochRestartInTransaction(dispatchDeps, {
          sessionId: s.id,
          fromEpoch: s.runEpoch,
          nextEpoch,
        });
        const eventPlan = buildOarWorkerEventPlan(dispatchDeps, {
          sessionId: s.id,
          runtime: s.runtime,
          prompt: epochRestart?.prompt ?? 'Continue on the newly selected account.',
          ...(epochRestart === undefined ? { promptOrigin: SYSTEM_INPUT.quotaSwitched } : {}),
          runEpoch: nextEpoch,
          clientMessageId: epochRestart?.clientMessageId ?? newRecordId(),
          projectId,
          runner: row,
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
    if (committed === null) {
      skipped.push(sessionId);
      continue;
    }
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

export async function switchOarSessionAccount(
  ctx: AppContext,
  input: { teamId: string; sessionId: string; accountId: string },
) {
  const dispatchDeps = oarWorkerDispatchOf(ctx);
  const row = ctx.db
    .select()
    .from(session)
    .where(and(eq(session.id, input.sessionId), eq(session.teamId, input.teamId)))
    .get();
  if (!row) throw notFound(`OAR session ${input.sessionId}`);
  if (row.kind !== 'worker') {
    throw new HttpError(409, 'Only worker sessions can switch accounts');
  }
  const vendor = accountVendorOfHarnessRuntime(row.runtime);
  if (vendor === null) {
    throw new HttpError(400, `Runtime ${row.runtime} does not use runner accounts`);
  }
  const targetAccountId = input.accountId.trim();
  if (!targetAccountId) {
    throw new HttpError(400, 'accountId is required');
  }

  if (row.machineId !== null) {
    const machineRow = requireActiveMachine(ctx, input.teamId, row.machineId);
    const vendorAccounts = parseStoredCapabilities(machineRow.capabilities)?.accounts?.[vendor];
    if (
      vendorAccounts !== undefined &&
      vendorAccounts.accounts.length > 0 &&
      !vendorAccounts.accounts.some((acc) => acc.id === targetAccountId)
    ) {
      throw new HttpError(400, `Unknown account ${targetAccountId} for ${vendor}`);
    }
  }

  const priorMeta = dispatchDeps.store.readSessionMetadata(row.id);
  const fromAccountId = priorMeta?.accountId?.trim();
  if (fromAccountId === targetAccountId) {
    return {
      ok: true as const,
      restarted: false,
      session: withOarSessionAccount(dispatchDeps.store, row),
    };
  }

  if (!(ACTIVE_WORKER_STATUSES as readonly string[]).includes(row.status)) {
    if (row.status === 'rate_limited' || sessionHasActiveQuotaWait(ctx, row.id)) {
      clearQuotaWaitOnManualAccountSwitch(ctx, row.id);
      await handoffOarSession(oarHandoffDepsOf(ctx), {
        sessionId: row.id,
        accountId: targetAccountId,
      });
      const resumed = ctx.db.select().from(session).where(eq(session.id, row.id)).get() ?? row;
      return {
        ok: true as const,
        restarted: true,
        session: withOarSessionAccount(dispatchDeps.store, resumed),
      };
    }
    dispatchDeps.store.writeSessionMetadata(row.id, {
      ...(priorMeta ?? {}),
      accountId: targetAccountId,
    });
    return {
      ok: true as const,
      restarted: false,
      session: withOarSessionAccount(dispatchDeps.store, row),
    };
  }

  if (row.machineId === null || !ctx.machineHub.isConnected(row.machineId)) {
    throw new HttpError(409, 'Runner is offline.');
  }

  if (row.status === 'warm_idle') {
    ctx.machineHub.sendToMachine(row.machineId, {
      type: 'oar.worker.dispose',
      sessionId: row.id,
      runEpoch: row.runEpoch,
    });
  } else {
    ctx.machineHub.sendToMachine(row.machineId, {
      type: 'oar.worker.abort',
      sessionId: row.id,
      runEpoch: row.runEpoch,
    });
  }

  const nextEpoch = row.runEpoch + 1;
  const linkedTodo = ctx.db
    .select({ projectId: todo.projectId })
    .from(todo)
    .where(eq(todo.latestBuildId, row.id))
    .get();
  const projectId = priorMeta?.projectId ?? linkedTodo?.projectId ?? null;
  const runner = runnerRef(ctx.db, row.machineId);
  if (fromAccountId) {
    const machineRow = ctx.db.select().from(machine).where(eq(machine.id, row.machineId)).get();
    const vendorAccounts = parseStoredCapabilities(machineRow?.capabilities)?.accounts?.[vendor];
    const fromLabel =
      vendorAccounts?.accounts.find((a) => a.id === fromAccountId)?.label || fromAccountId;
    const toLabel =
      vendorAccounts?.accounts.find((a) => a.id === targetAccountId)?.label || targetAccountId;
    try {
      await appendAccountSwitchStreamRecord(dispatchDeps.store, row.id, row.runEpoch, {
        event: ACCOUNT_SWITCH_EVENT,
        state: 'switched',
        vendor,
        fromAccountId,
        toAccountId: targetAccountId,
        fromLabel,
        toLabel,
        machineName: runner.name,
        automatic: false,
      });
    } catch (err) {
      ctx.logger?.warn({ err, sessionId: row.id }, 'failed to append account_switch stream record');
    }
  }
  const committed = ctx.db.transaction(
    () => {
      const claimed = writeSessionStatus(ctx.db, {
        sessionId: row.id,
        status: 'opening',
        expectedRunEpoch: row.runEpoch,
        excludedFromStatuses: ['disposed', 'stopping'],
        closedAt: null,
        extra: { runEpoch: nextEpoch },
      });
      if (claimed !== 1) return null;
      const epochRestart = resolveFollowupEpochRestartInTransaction(dispatchDeps, {
        sessionId: row.id,
        fromEpoch: row.runEpoch,
        nextEpoch,
      });
      const eventPlan = buildOarWorkerEventPlan(dispatchDeps, {
        sessionId: row.id,
        runtime: row.runtime,
        prompt: epochRestart?.prompt ?? 'Continue on the newly selected account.',
        ...(epochRestart === undefined ? { promptOrigin: SYSTEM_INPUT.quotaSwitched } : {}),
        runEpoch: nextEpoch,
        clientMessageId: epochRestart?.clientMessageId ?? newRecordId(),
        projectId,
        runner,
        ...(typeof priorMeta?.model === 'string' ? { model: priorMeta.model } : {}),
        accountId: targetAccountId,
        ...(epochRestart?.ship !== undefined ? { ship: epochRestart.ship } : {}),
      });
      return { epochRestart, eventPlan };
    },
    { behavior: 'immediate' },
  );
  if (committed === null)
    throw new HttpError(409, 'OAR session state changed concurrently; account switch aborted.');
  emitFollowupEpochRestartUserEcho(dispatchDeps, {
    sessionId: row.id,
    runEpoch: row.runEpoch,
    restart: committed.epochRestart,
  });
  committed.eventPlan.recordMetadata();
  if (priorMeta?.prompt !== undefined) {
    const latestMeta = dispatchDeps.store.readSessionMetadata(row.id) ?? {};
    dispatchDeps.store.writeSessionMetadata(row.id, {
      ...latestMeta,
      prompt: priorMeta.prompt,
      accountId: targetAccountId,
    });
  }
  clearQuotaWaitOnManualAccountSwitch(ctx, row.id);
  ctx.machineHub.sendToMachine(row.machineId, committed.eventPlan.event);

  const fresh = ctx.db.select().from(session).where(eq(session.id, row.id)).get() ?? row;
  return {
    ok: true as const,
    restarted: true,
    session: withOarSessionAccount(dispatchDeps.store, fresh),
  };
}

export async function patchMachineVendorAccount(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    accountId: string;
    label?: string;
    paused?: boolean;
  },
): Promise<{ ok: true }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.patchAccount(input.teamId, input.vendor, input.accountId, {
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.paused !== undefined ? { paused: input.paused } : {}),
    });
  }
  const row = await changeAccountsOnRunner(
    ctx,
    requireActiveMachine(ctx, input.teamId, input.machineId),
    {
      type: 'machine.account.patch',
      vendor: input.vendor,
      accountId: input.accountId,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.paused !== undefined ? { paused: input.paused } : {}),
    },
  );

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

export async function setMachineVendorRoutingMode(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    routingMode: AccountRoutingMode;
  },
): Promise<{ ok: true; routingMode: AccountRoutingMode }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.setRoutingMode(input.teamId, input.vendor, input.routingMode);
  }
  const row = requireActiveMachine(ctx, input.teamId, input.machineId);
  updateStoredAccounts(ctx, row, (caps) => {
    const existingVendor = caps.accounts?.[input.vendor];
    if (!existingVendor) return null;
    return {
      ...caps,
      accounts: {
        ...caps.accounts,
        [input.vendor]: {
          ...existingVendor,
          routingMode: input.routingMode,
        },
      },
    };
  });
  return { ok: true, routingMode: input.routingMode };
}

export async function reorderMachineVendorAccounts(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    accountIds: readonly string[];
  },
): Promise<{ ok: true }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    return ctx.serverAccounts.setOrder(input.teamId, input.vendor, input.accountIds);
  }
  const row = await changeAccountsOnRunner(
    ctx,
    requireActiveMachine(ctx, input.teamId, input.machineId),
    { type: 'machine.account.order', vendor: input.vendor, accountIds: [...input.accountIds] },
  );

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

export async function deleteMachineVendorAccount(
  ctx: AppContext,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    accountId: string;
    everywhere: boolean;
  },
): Promise<{ ok: true }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    const res = ctx.serverAccounts.deleteAccount(input.teamId, input.vendor, input.accountId);
    cleanupRemovedAccountRoutingState({
      db: ctx.db,
      store: oarStreamStoreOf(ctx),
      teamId: input.teamId,
      machineId: input.machineId,
      vendor: input.vendor,
      accountId: input.accountId,
    });
    return res;
  }
  const before = requireActiveMachine(ctx, input.teamId, input.machineId);
  const removed = parseStoredCapabilities(before.capabilities)?.accounts?.[
    input.vendor
  ]?.accounts.find((account) => account.id === input.accountId);
  noteManualAccountSelection(input.teamId, before.id, input.vendor);
  const row = await changeAccountsOnRunner(ctx, before, {
    type: 'machine.account.delete',
    vendor: input.vendor,
    accountId: input.accountId,
    ...(input.everywhere ? { everywhere: true as const } : {}),
  });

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
  cleanupRemovedAccountRoutingState({
    db: ctx.db,
    store: oarStreamStoreOf(ctx),
    teamId: input.teamId,
    machineId: row.id,
    vendor: input.vendor,
    accountId: input.accountId,
  });
  if (removed !== undefined) {
    noteAccountRemovedFromRunner(
      ctx,
      input.teamId,
      row.id,
      input.vendor,
      accountIdentityKey(removed),
    );
  }
  return { ok: true };
}
