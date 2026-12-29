import { randomBytes } from 'node:crypto';
import type { MachineStreamEvent } from '@cairn/shared';
import type { MachineWakeHub } from './machine-wake-hub.js';

export type RunnerReplyHub = Pick<
  MachineWakeHub,
  'connectionId' | 'onDisconnect' | 'sendToMachine'
>;

type RunnerRequest<Event = MachineStreamEvent> = Event extends unknown
  ? 'requestId' extends keyof Event
    ? Omit<Event, 'requestId'>
    : never
  : never;
type ReplyKind =
  | 'account-change'
  | 'model-check'
  | 'worktrees-remove'
  | 'disk-cleanup'
  | 'app-output'
  | 'browser-ensure';

interface PendingReply {
  kind: ReplyKind;
  machineId: string;
  connectionId: string;
  finish(result: unknown): void;
}

const pendingByHub = new WeakMap<RunnerReplyHub, Map<string, PendingReply>>();

export function requestRunnerReply<Result, Timeout>(
  hub: RunnerReplyHub,
  machineId: string,
  kind: ReplyKind,
  event: RunnerRequest,
  timeout: { ms: number; outcome: Timeout },
): Promise<Result | Timeout | { status: 'offline' }> {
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
    const finish = (outcome: Result | Timeout | { status: 'offline' }) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish(timeout.outcome), timeout.ms);
    const unsubscribe = hub.onDisconnect((id) => {
      if (id === machineId) finish({ status: 'offline' });
    });
    active.set(requestId, {
      kind,
      machineId,
      connectionId,
      finish: (result) => finish(result as Result),
    });
    if (!hub.sendToMachine(machineId, { ...event, requestId } as MachineStreamEvent)) {
      finish({ status: 'offline' });
    }
  });
}

export function acceptRunnerReply(
  hub: RunnerReplyHub,
  machineId: string,
  kind: ReplyKind,
  requestId: string,
  reply: { connectionId: string; result: unknown },
): boolean {
  const pending = pendingByHub.get(hub)?.get(requestId);
  if (
    pending?.kind !== kind ||
    pending.machineId !== machineId ||
    pending.connectionId !== reply.connectionId ||
    hub.connectionId(machineId) !== reply.connectionId
  )
    return false;
  pending.finish(reply.result);
  return true;
}
