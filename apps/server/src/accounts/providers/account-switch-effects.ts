import {
  type AccountSuspension,
  type AccountSwitchReason,
  type AccountSwitchState,
  type AccountVendor,
  DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  QUOTA_EXHAUSTED_KIND,
  type QuotaUsageRecap,
  quotaExhaustedContentSchema,
  quotaGroupOfModel,
  SSE_EVENT_TYPES,
  storesQuotaHoldsForVendor,
  type UserRecord,
} from '@cairn/shared';
import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  machine,
  project,
  session,
  team,
  todo,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { existingCoordinatorThread } from '../../runtime/coordinator/coordinator-rows.js';
import {
  coordinatorThreadRow,
  ensureChief,
  insertCoordinatorThread,
} from '../../runtime/coordinator/coordinator-store.js';
import type { MachinePresenceFacet, TeamStreamHub } from '../../system/events.js';
import {
  applyQuotaHoldToAccount,
  normalizeAccountIdentity,
  propagateSharedIdentityHold,
  sharedCooldownKey,
} from './shared-identity-cooldown.js';

type MachineRow = typeof machine.$inferSelect;

export interface AccountSwitchHost {
  readonly db: Db;
  readonly hub: TeamStreamHub;
  readonly machineHub: { sendToMachine(machineId: string, ev: MachineStreamEvent): boolean };
}

export function isTeamAutomaticAccountSwitchingEnabled(
  ctx: Pick<AccountSwitchHost, 'db'>,
  teamId: string,
): boolean {
  const row = ctx.db
    .select({ enabled: team.automaticAccountSwitching })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  return row?.enabled === true;
}

function publishRunnerAccounts(
  ctx: AccountSwitchHost,
  machineRow: MachineRow,
  caps: MachineCapabilities,
  vendor: AccountVendor,
  vendorAccounts: NonNullable<NonNullable<MachineCapabilities['accounts']>[AccountVendor]>,
): void {
  const updatedCaps: MachineCapabilities = {
    ...caps,
    accounts: { ...caps.accounts, [vendor]: vendorAccounts },
  };
  ctx.db
    .update(machine)
    .set({ capabilities: updatedCaps })
    .where(eq(machine.id, machineRow.id))
    .run();
  ctx.hub.publish(machineRow.teamId, () => ({
    type: SSE_EVENT_TYPES.machinePresence,
    machineId: machineRow.id,
    online: machineRow.online,
    facets: ['accounts'] satisfies MachinePresenceFacet[],
  }));
}

export function suspendRunnerAccount(
  ctx: AccountSwitchHost,
  input: {
    machineRow: MachineRow;
    caps: MachineCapabilities | null | undefined;
    vendor: AccountVendor;
    accountId: string;
    suspension: AccountSuspension;
  },
): void {
  const { machineRow, caps, vendor, accountId, suspension } = input;
  const vendorAccounts = caps?.accounts?.[vendor];
  const current = vendorAccounts?.accounts.find((acc) => acc.id === accountId);
  if (current?.state === 'suspended') return;
  ctx.machineHub.sendToMachine(machineRow.id, {
    type: 'machine.account.patch',
    vendor,
    accountId,
    suspended: suspension,
  });
  if (caps === undefined || caps === null || vendorAccounts === undefined) return;
  publishRunnerAccounts(ctx, machineRow, caps, vendor, {
    ...vendorAccounts,
    accounts: vendorAccounts.accounts.map((acc) =>
      acc.id === accountId
        ? {
            ...acc,
            state: 'suspended' as const,
            ...(suspension.appealUrl !== undefined ? { appealUrl: suspension.appealUrl } : {}),
          }
        : acc,
    ),
  });
}

export function retireRunnerAccountOnQuota(
  ctx: AccountSwitchHost,
  input: {
    machineRow: MachineRow;
    caps: MachineCapabilities | null | undefined;
    vendor: AccountVendor;
    fromAccountId: string;
    nextAccount: MachineAccountEntry | null;
    model: string | undefined;
    quotaGroup?: ReturnType<typeof quotaGroupOfModel>;
    resetsAt: number | null;
    now: number;
  },
): void {
  const { machineRow, caps, vendor, fromAccountId, nextAccount, resetsAt, now } = input;
  const existingVendor = caps?.accounts?.[vendor];
  if (!storesQuotaHoldsForVendor(vendor)) {
    if (nextAccount !== null) {
      ctx.machineHub.sendToMachine(machineRow.id, {
        type: 'machine.account.set_active',
        vendor,
        accountId: nextAccount.id,
      });
      if (caps !== undefined && caps !== null && existingVendor !== undefined) {
        publishRunnerAccounts(ctx, machineRow, caps, vendor, {
          ...existingVendor,
          activeAccountId: nextAccount.id,
        });
      }
    }
    return;
  }
  const quotaGroup =
    input.quotaGroup !== undefined && input.quotaGroup !== null
      ? input.quotaGroup
      : quotaGroupOfModel(vendor, input.model);
  const holdUntil =
    resetsAt !== null && resetsAt > now ? resetsAt : now + DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS;
  const limitedUntil = holdUntil;
  const cooldownUntil = holdUntil;
  if (fromAccountId !== '') {
    ctx.machineHub.sendToMachine(machineRow.id, {
      type: 'machine.account.patch',
      vendor,
      accountId: fromAccountId,
      limitedUntil,
      cooldownUntil,
      ...(quotaGroup !== null ? { quotaGroup } : {}),
    });
  }
  const sourceEntry = existingVendor?.accounts.find((acc) => acc.id === fromAccountId);
  if (nextAccount !== null) {
    ctx.machineHub.sendToMachine(machineRow.id, {
      type: 'machine.account.set_active',
      vendor,
      accountId: nextAccount.id,
    });
  }
  if (caps !== undefined && caps !== null && existingVendor !== undefined) {
    publishRunnerAccounts(ctx, machineRow, caps, vendor, {
      ...existingVendor,
      ...(nextAccount !== null ? { activeAccountId: nextAccount.id } : {}),
      accounts: existingVendor.accounts.map((acc) =>
        acc.id === fromAccountId
          ? applyQuotaHoldToAccount(acc, quotaGroup, limitedUntil, cooldownUntil, now)
          : acc,
      ),
    });
  }
  const cooldownKey = sharedCooldownKey({
    vendor,
    identity: sourceEntry?.identity,
    machineId: machineRow.id,
    accountId: fromAccountId,
    quotaGroup,
  });
  const normalizedIdentity = normalizeAccountIdentity(sourceEntry?.identity);
  if (cooldownKey.startsWith('id:') && normalizedIdentity !== null) {
    propagateSharedIdentityHold(ctx, {
      teamId: machineRow.teamId,
      sourceMachineId: machineRow.id,
      vendor,
      normalizedIdentity,
      quotaGroup,
      limitedUntil,
      cooldownUntil,
      now,
    });
  }
}

const QUOTA_EXHAUSTED_DEDUPE_MS = 5 * 60_000;
export const ACCOUNT_SWITCH_EVENT_DEDUPE_MS = 60_000;

const recentSwitchEventsByDb = new WeakMap<Db, Map<string, number>>();

function recentSwitchEventsFor(db: Db): Map<string, number> {
  let map = recentSwitchEventsByDb.get(db);
  if (map === undefined) {
    map = new Map();
    recentSwitchEventsByDb.set(db, map);
  }
  return map;
}

export function publishDeduplicatedAccountSwitchEvent(
  ctx: Pick<AccountSwitchHost, 'db' | 'hub'>,
  input: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    fromAccountId: string;
    toAccountId?: string;
    state: AccountSwitchState;
    automatic: boolean;
    sessionIds: readonly string[];
    reason?: AccountSwitchReason;
  },
  now: number = nowMs(),
): boolean {
  const key = [
    input.teamId,
    input.machineId,
    input.vendor,
    input.fromAccountId,
    input.toAccountId ?? '',
    input.state,
  ].join(':');
  const recent = recentSwitchEventsFor(ctx.db);
  const lastAt = recent.get(key);
  if (lastAt !== undefined && now - lastAt < ACCOUNT_SWITCH_EVENT_DEDUPE_MS) {
    return false;
  }
  recent.set(key, now);
  ctx.hub.publish(input.teamId, () => ({
    type: 'account_switch',
    machineId: input.machineId,
    vendor: input.vendor,
    fromAccountId: input.fromAccountId,
    ...(input.toAccountId !== undefined ? { toAccountId: input.toAccountId } : {}),
    state: input.state,
    automatic: input.automatic,
    ...(input.sessionIds.length > 0 ? { sessionIds: [...input.sessionIds] } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }));
  return true;
}

export function resolveScopedQuotaThread(
  deps: Pick<AccountSwitchHost, 'db' | 'hub'> & { user: UserRecord },
  input: {
    teamId: string;
    threadId?: string | null;
    projectId?: string | null;
    sessionId?: string | null;
  },
) {
  const explicitThreadId = input.threadId?.trim() || null;
  if (explicitThreadId !== null) {
    const row = deps.db
      .select()
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.id, explicitThreadId),
          eq(chiefThread.teamId, input.teamId),
          isNull(chiefThread.archivedAt),
        ),
      )
      .get();
    if (row !== undefined) return row;
  }
  const sessionRow = input.sessionId
    ? deps.db
        .select({
          parentChiefThreadId: session.parentChiefThreadId,
          projectId: session.projectId,
        })
        .from(session)
        .where(and(eq(session.id, input.sessionId), eq(session.teamId, input.teamId)))
        .get()
    : undefined;
  const parentThreadId = sessionRow?.parentChiefThreadId?.trim() || null;
  if (parentThreadId !== null) {
    const row = deps.db
      .select()
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.id, parentThreadId),
          eq(chiefThread.teamId, input.teamId),
          isNull(chiefThread.archivedAt),
        ),
      )
      .get();
    if (row !== undefined) return row;
  }
  const linkedTodoProjectId = input.sessionId
    ? (deps.db
        .select({ projectId: todo.projectId })
        .from(todo)
        .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
        .get()?.projectId ?? null)
    : null;
  const effectiveProjectId =
    input.projectId?.trim() || sessionRow?.projectId || linkedTodoProjectId || null;
  const chief = ensureChief(deps, input.teamId);
  if (effectiveProjectId !== null) {
    const existing = existingCoordinatorThread(deps, chief, effectiveProjectId);
    if (existing !== undefined) return existing;
    const proj = deps.db
      .select({ id: project.id, name: project.name })
      .from(project)
      .where(
        and(
          eq(project.id, effectiveProjectId),
          eq(project.teamId, input.teamId),
          isNull(project.archivedAt),
        ),
      )
      .get();
    if (proj === undefined) return null;
    return insertCoordinatorThread(deps, chief, { id: proj.id, name: proj.name }).row;
  }
  return coordinatorThreadRow(deps, chief);
}

export function writeCoordinatorQuotaExhaustedNotice(
  ctx: Pick<AccountSwitchHost, 'db' | 'hub'> & { user: UserRecord },
  input: {
    teamId: string;
    threadId?: string | null;
    projectId?: string | null;
    sessionId?: string | null;
    machineId?: string;
    machineName?: string;
    vendor: AccountVendor;
    exhaustedAccountLabel?: string;
    pausedTasks: number;
    earliestResetAt?: string;
    recap: QuotaUsageRecap;
    now?: number;
  },
): boolean {
  const now = input.now ?? nowMs();
  const thread = resolveScopedQuotaThread(
    { db: ctx.db, user: ctx.user, hub: ctx.hub },
    {
      teamId: input.teamId,
      threadId: input.threadId ?? null,
      projectId: input.projectId ?? null,
      sessionId: input.sessionId ?? null,
    },
  );
  if (thread === null) return false;
  const recent = ctx.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, thread.id),
        eq(chiefMessage.role, 'system'),
        gte(chiefMessage.createdAt, now - QUOTA_EXHAUSTED_DEDUPE_MS),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(20)
    .all();
  for (const row of recent) {
    if (typeof row.content !== 'string') continue;
    try {
      const parsed = JSON.parse(row.content) as {
        kind?: unknown;
        vendor?: unknown;
        machineId?: unknown;
      };
      if (
        parsed.kind === QUOTA_EXHAUSTED_KIND &&
        parsed.vendor === input.vendor &&
        parsed.machineId === input.machineId
      ) {
        return false;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[account-switch] ignoring malformed quota-exhausted notice row: ${detail}`);
    }
  }
  const content = quotaExhaustedContentSchema.parse({
    kind: QUOTA_EXHAUSTED_KIND,
    ...(input.machineId !== undefined ? { machineId: input.machineId } : {}),
    ...(input.machineName !== undefined ? { machineName: input.machineName } : {}),
    vendor: input.vendor,
    ...(input.exhaustedAccountLabel !== undefined
      ? { exhaustedAccountLabel: input.exhaustedAccountLabel }
      : {}),
    pausedTasks: input.pausedTasks,
    ...(input.earliestResetAt !== undefined ? { earliestResetAt: input.earliestResetAt } : {}),
    recap: input.recap,
  });
  ctx.db
    .insert(chiefMessage)
    .values({
      id: `quota-exhausted-${newRecordId()}`,
      threadId: thread.id,
      projectId: thread.projectId,
      role: 'system',
      content: JSON.stringify(content),
      createdAt: now,
    })
    .run();
  ctx.hub.publish(input.teamId, () => ({ type: 'chief.updated' }));
  return true;
}
