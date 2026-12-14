import { randomUUID } from 'node:crypto';
import type { MachineClipboardReply } from '@cairn/shared';
import type { MachineWakeHub } from './machine-wake-hub.js';

export type ClipboardReadOutcome =
  | { status: 'ok'; text: string }
  | { status: 'offline' }
  | { status: 'unavailable' };

interface PendingClipboardRead {
  machineId: string;
  connectionId: string;
  finish(result: ClipboardReadOutcome): void;
}

const reads = new WeakMap<MachineWakeHub, Map<string, PendingClipboardRead>>();
const READ_TIMEOUT_MS = 3_000;

export function requestComputerClipboard(
  hub: MachineWakeHub,
  machineId: string,
  signal: AbortSignal,
): Promise<ClipboardReadOutcome> {
  const connectionId = hub.connectionId(machineId);
  if (connectionId === undefined) return Promise.resolve({ status: 'offline' });
  if (signal.aborted) return Promise.resolve({ status: 'unavailable' });
  let pending = reads.get(hub);
  if (pending === undefined) {
    pending = new Map();
    reads.set(hub, pending);
  }
  const active = pending;
  if (active.size >= 64) {
    return Promise.resolve({ status: 'unavailable' });
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const finish = (result: ClipboardReadOutcome) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish({ status: 'unavailable' });
    const timer = setTimeout(abort, READ_TIMEOUT_MS);
    const unsubscribe = hub.onDisconnect((id) => {
      if (id === machineId) finish({ status: 'offline' });
    });
    signal.addEventListener('abort', abort, { once: true });
    active.set(requestId, { machineId, connectionId, finish });
    if (
      !hub.sendToMachine(machineId, {
        type: 'computer.clipboard.read',
        requestId,
      })
    ) {
      finish({ status: 'offline' });
    }
  });
}

export function acceptComputerClipboard(
  hub: MachineWakeHub,
  machineId: string,
  requestId: string,
  { connectionId, text }: MachineClipboardReply,
): boolean {
  const pending = reads.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== connectionId ||
    hub.connectionId(machineId) !== connectionId
  ) {
    return false;
  }
  pending.finish({ status: 'ok', text });
  return true;
}
