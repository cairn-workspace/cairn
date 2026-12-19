import { randomBytes } from 'node:crypto';
import type {
  MachineAccountChangeReply,
  MachineStreamEvent,
  RunnerAccountChangeResult,
} from '@cairn/shared';
import type { MachineWakeHub } from './machine-wake-hub.js';

type AccountChangeHub = Pick<MachineWakeHub, 'connectionId' | 'onDisconnect' | 'sendToMachine'>;

export type RunnerAccountChangeEvent = Extract<
  MachineStreamEvent,
  {
    type:
      | 'machine.account.set_active'
      | 'machine.account.patch'
      | 'machine.account.order'
      | 'machine.account.delete';
  }
>;

export type RunnerAccountChangeOutcome =
  | RunnerAccountChangeResult
  | { status: 'offline' }
  | { status: 'unconfirmed' };

interface PendingAccountChange {
  machineId: string;
  connectionId: string;
  finish(outcome: RunnerAccountChangeOutcome): void;
}

const pendingByHub = new WeakMap<AccountChangeHub, Map<string, PendingAccountChange>>();
export const ACCOUNT_CHANGE_TIMEOUT_MS = 90_000;

export function requestRunnerAccountChange(
  hub: AccountChangeHub,
  machineId: string,
  event: RunnerAccountChangeEvent,
  timeoutMs: number = ACCOUNT_CHANGE_TIMEOUT_MS,
): Promise<RunnerAccountChangeOutcome> {
  const connectionId = hub.connectionId(machineId);
  if (connectionId === undefined) return Promise.resolve({ status: 'offline' });
  let pending = pendingByHub.get(hub);
  if (pending === undefined) {
    pending = new Map();
    pendingByHub.set(hub, pending);
  }
  const active = pending;
  const requestId = randomBytes(18).toString('base64url');
  return new Promise((resolve) => {
    const finish = (outcome: RunnerAccountChangeOutcome) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: 'unconfirmed' }), timeoutMs);
    const unsubscribe = hub.onDisconnect((id) => {
      if (id === machineId) finish({ status: 'offline' });
    });
    active.set(requestId, { machineId, connectionId, finish });
    if (!hub.sendToMachine(machineId, { ...event, requestId })) finish({ status: 'offline' });
  });
}

export function acceptRunnerAccountChange(
  hub: AccountChangeHub,
  machineId: string,
  requestId: string,
  { connectionId, result }: MachineAccountChangeReply,
): boolean {
  const pending = pendingByHub.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== connectionId ||
    hub.connectionId(machineId) !== connectionId
  )
    return false;
  pending.finish(result);
  return true;
}
