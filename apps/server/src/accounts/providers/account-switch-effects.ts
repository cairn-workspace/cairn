import {
  ACCOUNT_SWITCHED_KIND,
  type AccountSuspension,
  type AccountVendor,
  accountSwitchedContentSchema,
  DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  QUOTA_EXHAUSTED_KIND,
  type QuotaUsageRecap,
  quotaExhaustedContentSchema,
  quotaGroupOfModel,
  SSE_EVENT_TYPES,
  type UserRecord,
} from '@cairn/shared';
import { and, desc, eq, gte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, machine, team } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { coordinatorThreadRow, ensureChief } from '../../services/coordinator/coordinator-store.js';
import type { MachinePresenceFacet, TeamStreamHub } from '../../system/events.js';
import { buildAccountQuotaRecap } from './quota-usage-recap.js';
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
  const quotaGroup = input.quotaGroup ?? quotaGroupOfModel(vendor, input.model);
  const hasExplicitReset = resetsAt !== null && resetsAt > now;
  const limitedUntil = hasExplicitReset ? resetsAt : now + DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS;
  const cooldownUntil =
    nextAccount !== null ? now + DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS : limitedUntil;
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
  const existingVendor = caps?.accounts?.[vendor];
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

export function writeCoordinatorAccountSwitchedNotice(
  ctx: Pick<AccountSwitchHost, 'db' | 'hub'> & { user: UserRecord },
  input: {
    teamId: string;
    threadId?: string;
    machineId: string;
    machineName: string;
    vendor: AccountVendor;
    fromLabel: string;
    toLabel: string;
    automatic: boolean;
    moved: number;
    fromAccountId?: string;
    machineRow?: Pick<MachineRow, 'id' | 'name' | 'capabilities'> | null;
    nextAccount?: MachineAccountEntry | null;
    recap?: QuotaUsageRecap;
    summary?: string;
    limitedModel?: string;
    limitReason?: string;
  },
): void {
  const recap =
    input.recap ??
    (input.automatic && input.fromAccountId !== undefined && input.fromAccountId.trim() !== ''
      ? buildAccountQuotaRecap(ctx.db, {
          teamId: input.teamId,
          vendor: input.vendor,
          accountIds: [input.fromAccountId],
          machineRow: input.machineRow ?? null,
          nextAccount: input.nextAccount ?? null,
          ...(input.limitedModel !== undefined ? { limitedModel: input.limitedModel } : {}),
          ...(input.limitReason !== undefined ? { limitReason: input.limitReason } : {}),
        })
      : undefined);
  const content = accountSwitchedContentSchema.parse({
    kind: ACCOUNT_SWITCHED_KIND,
    machineId: input.machineId,
    machineName: input.machineName,
    vendor: input.vendor,
    fromLabel: input.fromLabel,
    toLabel: input.toLabel,
    automatic: input.automatic,
    moved: input.moved,
    ...(recap !== undefined ? { recap } : {}),
    ...(input.summary !== undefined && input.summary.trim() !== ''
      ? { summary: input.summary.trim() }
      : {}),
    ...(input.limitedModel !== undefined && input.limitedModel.trim() !== ''
      ? { limitedModel: input.limitedModel.trim() }
      : {}),
    ...(input.limitReason !== undefined && input.limitReason.trim() !== ''
      ? { limitReason: input.limitReason.trim() }
      : {}),
  });
  const threadId =
    input.threadId ??
    coordinatorThreadRow(
      { db: ctx.db, user: ctx.user, hub: ctx.hub },
      ensureChief({ db: ctx.db, user: ctx.user, hub: ctx.hub }, input.teamId),
    ).id;
  ctx.db
    .insert(chiefMessage)
    .values({
      id: `account-switched-${newRecordId()}`,
      threadId,
      role: 'system',
      content: JSON.stringify(content),
      createdAt: nowMs(),
    })
    .run();
  ctx.hub.publish(input.teamId, () => ({ type: 'chief.updated' }));
}

export function writeCoordinatorQuotaExhaustedNotice(
  ctx: Pick<AccountSwitchHost, 'db' | 'hub'> & { user: UserRecord },
  input: {
    teamId: string;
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
  const chief = ensureChief({ db: ctx.db, user: ctx.user, hub: ctx.hub }, input.teamId);
  const thread = coordinatorThreadRow({ db: ctx.db, user: ctx.user, hub: ctx.hub }, chief);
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
      role: 'system',
      content: JSON.stringify(content),
      createdAt: now,
    })
    .run();
  ctx.hub.publish(input.teamId, () => ({ type: 'chief.updated' }));
  return true;
}
