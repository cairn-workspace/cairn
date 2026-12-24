import { randomUUID } from 'node:crypto';
import type {
  MachineWorkspaceFileRawError,
  MachineWorkspaceFileReply,
  WorkspaceFileRawErrorResult,
  WorkspaceFileResult,
} from '@cairn/shared';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';

export type FileReadOutcome = WorkspaceFileResult | { status: 'offline' };

export interface RawFileRangeSpec {
  rangeStart?: number;
  rangeEnd?: number;
  rangeSuffix?: number;
}

export interface RawFileStreamMeta {
  connectionId: string;
  totalSize: number;
  start: number;
  end: number;
  partial: boolean;
}

export type RawFileReadOutcome =
  | {
      status: 'ok';
      totalSize: number;
      start: number;
      end: number;
      partial: boolean;
      body: ReadableStream<Uint8Array>;
      cancel: () => void;
    }
  | WorkspaceFileRawErrorResult
  | { status: 'offline' };

interface PendingRead {
  machineId: string;
  connectionId: string;
  finish(result: FileReadOutcome): void;
}

interface PendingRawRead {
  machineId: string;
  connectionId: string;
  signal: AbortSignal;
  finish(result: RawFileReadOutcome): void;
}

const reads = new WeakMap<MachineWakeHub, Map<string, PendingRead>>();
const rawReads = new WeakMap<MachineWakeHub, Map<string, PendingRawRead>>();
const READ_TIMEOUT_MS = 6_000;
const RAW_HEADER_TIMEOUT_MS = 15_000;

export function requestWorkspaceFile(
  hub: MachineWakeHub,
  source: { teamId: string; machineId: string; workspace: string },
  path: string,
  signal: AbortSignal,
): Promise<FileReadOutcome> {
  const { machineId, teamId, workspace } = source;
  const connectionId = hub.connectionId(machineId);
  if (connectionId === undefined) return Promise.resolve({ status: 'offline' });
  if (signal.aborted) return Promise.resolve({ status: 'unavailable' });
  let pending = reads.get(hub);
  if (pending === undefined) {
    pending = new Map();
    reads.set(hub, pending);
  }
  const active = pending;
  if (
    active.size >= 64 ||
    [...active.values()].filter((read) => read.machineId === machineId).length >= 4
  ) {
    return Promise.resolve({ status: 'unavailable' });
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const finish = (result: FileReadOutcome) => {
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
      !hub.pushWorkspaceFileRead(teamId, machineId, connectionId, {
        type: 'workspace.file.read',
        requestId,
        workspace,
        path,
      })
    )
      finish({ status: 'offline' });
  });
}

export function acceptWorkspaceFile(
  hub: MachineWakeHub,
  machineId: string,
  requestId: string,
  { connectionId, result }: MachineWorkspaceFileReply,
): boolean {
  const pending = reads.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== connectionId ||
    hub.connectionId(machineId) !== connectionId
  )
    return false;
  pending.finish(result);
  return true;
}

export function requestWorkspaceFileRaw(
  hub: MachineWakeHub,
  source: { teamId: string; machineId: string; workspace: string },
  path: string,
  range: RawFileRangeSpec,
  signal: AbortSignal,
): Promise<RawFileReadOutcome> {
  const { machineId, teamId, workspace } = source;
  const connectionId = hub.connectionId(machineId);
  if (connectionId === undefined) return Promise.resolve({ status: 'offline' });
  if (signal.aborted) return Promise.resolve({ status: 'unavailable' });
  let pending = rawReads.get(hub);
  if (pending === undefined) {
    pending = new Map();
    rawReads.set(hub, pending);
  }
  const active = pending;
  if (
    active.size >= 64 ||
    [...active.values()].filter((read) => read.machineId === machineId).length >= 8
  ) {
    return Promise.resolve({ status: 'unavailable' });
  }
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const finish = (result: RawFileReadOutcome) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish({ status: 'unavailable' });
    const timer = setTimeout(abort, RAW_HEADER_TIMEOUT_MS);
    const unsubscribe = hub.onDisconnect((id) => {
      if (id === machineId) finish({ status: 'offline' });
    });
    signal.addEventListener('abort', abort, { once: true });
    active.set(requestId, { machineId, connectionId, signal, finish });
    if (
      !hub.pushWorkspaceFileRawRead(teamId, machineId, connectionId, {
        type: 'workspace.file.raw',
        requestId,
        workspace,
        path,
        ...(range.rangeStart !== undefined ? { rangeStart: range.rangeStart } : {}),
        ...(range.rangeEnd !== undefined ? { rangeEnd: range.rangeEnd } : {}),
        ...(range.rangeSuffix !== undefined ? { rangeSuffix: range.rangeSuffix } : {}),
      })
    ) {
      finish({ status: 'offline' });
    }
  });
}

export function acceptWorkspaceFileRawError(
  hub: MachineWakeHub,
  machineId: string,
  requestId: string,
  { connectionId, result }: MachineWorkspaceFileRawError,
): boolean {
  const pending = rawReads.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== connectionId ||
    hub.connectionId(machineId) !== connectionId
  )
    return false;
  pending.finish(result);
  return true;
}

export function acceptWorkspaceFileRawStream(
  hub: MachineWakeHub,
  machineId: string,
  requestId: string,
  meta: RawFileStreamMeta,
  sourceBody: ReadableStream<Uint8Array> | null,
): { accepted: true; done: Promise<void> } | { accepted: false } {
  const pending = rawReads.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== meta.connectionId ||
    hub.connectionId(machineId) !== meta.connectionId
  ) {
    return { accepted: false };
  }

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  let settled = false;
  const markDone = () => {
    if (settled) return;
    settled = true;
    resolveDone();
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = sourceBody
    ? sourceBody.getReader()
    : null;
  let cancelled = false;

  const cancelReader = () => {
    if (cancelled) return;
    cancelled = true;
    const r = reader;
    reader = null;
    if (r) {
      void r.cancel().catch(() => {});
    }
    markDone();
  };

  const onClientAbort = () => cancelReader();
  pending.signal.addEventListener('abort', onClientAbort, { once: true });

  const expectedLength = meta.end >= meta.start ? meta.end - meta.start + 1 : 0;
  let forwarded = 0;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || reader === null) {
        try {
          controller.close();
        } catch {
          // already closed
        }
        pending.signal.removeEventListener('abort', onClientAbort);
        markDone();
        return;
      }
      try {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) {
          reader = null;
          controller.close();
          pending.signal.removeEventListener('abort', onClientAbort);
          markDone();
          return;
        }
        if (value && value.byteLength > 0) {
          forwarded += value.byteLength;
          if (forwarded > expectedLength) {
            cancelReader();
            pending.signal.removeEventListener('abort', onClientAbort);
            controller.error(new Error('workspace file raw stream exceeded declared length'));
            return;
          }
          controller.enqueue(value);
        }
      } catch (err) {
        reader = null;
        pending.signal.removeEventListener('abort', onClientAbort);
        markDone();
        controller.error(err);
      }
    },
    cancel() {
      pending.signal.removeEventListener('abort', onClientAbort);
      cancelReader();
    },
  });

  pending.finish({
    status: 'ok',
    totalSize: meta.totalSize,
    start: meta.start,
    end: meta.end,
    partial: meta.partial,
    body,
    cancel: () => {
      pending.signal.removeEventListener('abort', onClientAbort);
      cancelReader();
    },
  });

  return { accepted: true, done };
}
