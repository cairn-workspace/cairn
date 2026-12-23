import {
  ACCOUNT_SWITCHED_KIND,
  type AccountSuspension,
  type AccountVendor,
  accountSwitchedContentSchema,
  DEFAULT_ACCOUNT_SWITCH_COOLDOWN_MS,
  everyQuotaGroupHeld,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  type QuotaGroup,
  quotaGroupOfModel,
  SSE_EVENT_TYPES,
  type UserRecord,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, machine, team } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { coordinatorThreadRow, ensureChief } from '../coordinator/coordinator-store.js';
import type { MachinePresenceFacet, TeamStreamHub } from '../system/events.js';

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

function heldAccount(
  acc: MachineAccountEntry,
  quotaGroup: QuotaGroup | null,
  limitedUntil: number,
  cooldownUntil: number,
  now: number,
): MachineAccountEntry {
  const held: MachineAccountEntry =
    quotaGroup === null
      ? { ...acc, limitedUntil, cooldownUntil, heldAt: now }
      : {
          ...acc,
          groupHolds: {
            ...acc.groupHolds,
            [quotaGroup]: { limitedUntil, cooldownUntil, heldAt: now },
          },
        };
  return everyQuotaGroupHeld(held, now) ? { ...held, state: 'limited' } : held;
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
    resetsAt: number | null;
    now: number;
  },
): boolean {
  const { machineRow, caps, vendor, fromAccountId, nextAccount, resetsAt, now } = input;
  const quotaGroup = quotaGroupOfModel(vendor, input.model);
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
  if (nextAccount !== null) {
    const setSent = ctx.machineHub.sendToMachine(machineRow.id, {
      type: 'machine.account.set_active',
      vendor,
      accountId: nextAccount.id,
    });
    if (!setSent) return false;
  }

  const existingVendor = caps?.accounts?.[vendor];
  if (caps !== undefined && caps !== null && existingVendor !== undefined) {
    publishRunnerAccounts(ctx, machineRow, caps, vendor, {
      ...existingVendor,
      activeAccountId: nextAccount?.id ?? existingVendor.activeAccountId,
      accounts: existingVendor.accounts.map((acc) =>
        acc.id === fromAccountId
          ? heldAccount(acc, quotaGroup, limitedUntil, cooldownUntil, now)
          : acc,
      ),
    });
  }
  return true;
}

export function writeCoordinatorAccountSwitchedNotice(
  ctx: Pick<AccountSwitchHost, 'db' | 'hub'> & { user: UserRecord },
  input: {
    teamId: string;
    machineId: string;
    machineName: string;
    vendor: AccountVendor;
    fromLabel: string;
    toLabel: string;
    automatic: boolean;
    moved: number;
  },
): void {
  const content = accountSwitchedContentSchema.parse({
    kind: ACCOUNT_SWITCHED_KIND,
    machineId: input.machineId,
    machineName: input.machineName,
    vendor: input.vendor,
    fromLabel: input.fromLabel,
    toLabel: input.toLabel,
    automatic: input.automatic,
    moved: input.moved,
  });
  const chief = ensureChief({ db: ctx.db, user: ctx.user, hub: ctx.hub }, input.teamId);
  const thread = coordinatorThreadRow({ db: ctx.db, user: ctx.user, hub: ctx.hub }, chief);
  ctx.db
    .insert(chiefMessage)
    .values({
      id: `account-switched-${newRecordId()}`,
      threadId: thread.id,
      role: 'system',
      content: JSON.stringify(content),
      createdAt: nowMs(),
    })
    .run();
  ctx.hub.publish(input.teamId, () => ({ type: 'chief.updated' }));
}
