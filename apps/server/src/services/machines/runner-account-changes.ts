import {
  ACCOUNT_CHANGE_ERRORS,
  ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL,
  type MachineAccountChangeReply,
  type MachineStreamEvent,
  parseStoredCapabilities,
  type RunnerAccountChangeResult,
  runnerProtocolOf,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { AppContext } from '../../system/context.js';
import { acceptRunnerReply, type RunnerReplyHub, requestRunnerReply } from './runner-replies.js';
import { isServerHostMachineId } from './server-host-accounts.js';

export type RunnerAccountChangeEvent = Extract<
  MachineStreamEvent,
  {
    type:
      | 'machine.account.set_active'
      | 'machine.account.patch'
      | 'machine.account.order'
      | 'machine.account.delete'
      | 'machine.account.redeem_limit_reset'
      | 'machine.account.refresh_quota';
  }
>;

export type RunnerAccountChangeOutcome =
  RunnerAccountChangeResult | { status: 'offline' } | { status: 'unconfirmed' };

export const ACCOUNT_CHANGE_TIMEOUT_MS = 90_000;

export function requestRunnerAccountChange(
  hub: RunnerReplyHub,
  machineId: string,
  event: RunnerAccountChangeEvent,
  timeoutMs: number = ACCOUNT_CHANGE_TIMEOUT_MS,
): Promise<RunnerAccountChangeOutcome> {
  return requestRunnerReply<RunnerAccountChangeResult, { status: 'unconfirmed' }>(
    hub,
    machineId,
    'account-change',
    event,
    { ms: timeoutMs, outcome: { status: 'unconfirmed' } },
  );
}

export function requireAccountChangeRunner(
  ctx: AppContext,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly serverHostMessage: string;
    readonly serverHostErrorCode: string;
    readonly outdatedMessage: string;
  },
) {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    throw new HttpError(409, input.serverHostMessage, input.serverHostErrorCode);
  }
  const row = ctx.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.id, input.machineId),
        eq(machine.teamId, input.teamId),
        isNull(machine.retiredAt),
      ),
    )
    .get();
  if (!row) throw notFound(`machine ${input.machineId}`);
  if (
    runnerProtocolOf(parseStoredCapabilities(row.capabilities)) <
    ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL
  ) {
    throw new HttpError(409, input.outdatedMessage, ACCOUNT_CHANGE_ERRORS.runnerOutdated);
  }
  return row;
}

export function acceptRunnerAccountChange(
  hub: RunnerReplyHub,
  machineId: string,
  requestId: string,
  reply: MachineAccountChangeReply,
): boolean {
  return acceptRunnerReply(hub, machineId, 'account-change', requestId, reply);
}
