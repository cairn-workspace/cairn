import type {
  MachineAccountChangeReply,
  MachineStreamEvent,
  RunnerAccountChangeResult,
} from '@cairn/shared';
import { acceptRunnerReply, type RunnerReplyHub, requestRunnerReply } from './runner-replies.js';

export type RunnerAccountChangeEvent = Extract<
  MachineStreamEvent,
  {
    type:
      | 'machine.account.set_active'
      | 'machine.account.patch'
      | 'machine.account.order'
      | 'machine.account.delete'
      | 'machine.account.redeem_limit_reset';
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

export function acceptRunnerAccountChange(
  hub: RunnerReplyHub,
  machineId: string,
  requestId: string,
  reply: MachineAccountChangeReply,
): boolean {
  return acceptRunnerReply(hub, machineId, 'account-change', requestId, reply);
}
