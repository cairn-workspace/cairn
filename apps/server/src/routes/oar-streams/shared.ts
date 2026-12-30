import { randomUUID } from 'node:crypto';
import { getRoleProfile } from '@cairn/oar-runtime';
import {
  CLIENT_ERROR_CODES,
  isHarnessRuntime,
  type MachineOarWorkerControlAction,
  type MachineOarWorkerControlResultBody,
  machineOarWorkerControlEventSchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { chiefThread, machine, session } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import {
  admitOarSessionWrite,
  type OarStreamStore,
  StreamSequenceConflictError,
  StreamSequenceGapError,
} from '../../services/oar/oar-stream-store.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../services/oar/oar-worker-dispatch-context.js';
import type { AppContext } from '../../system/context.js';

export function oarWorkerTodoSyncDepsOf(ctx: AppContext) {
  return {
    db: ctx.db,
    hub: ctx.hub,
    user: ctx.user,
    machineHub: ctx.machineHub,
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    store: oarStreamStoreOf(ctx),
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    attachmentsDir: ctx.attachmentsDir,
    dispatchDeps: oarWorkerDispatchOf(ctx),
  };
}

export function oarControlPlaneDepsOf(ctx: AppContext) {
  return {
    db: ctx.db,
    hub: ctx.hub,
    store: oarStreamStoreOf(ctx),
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    user: ctx.user,
    ...(ctx.vapidKeys !== undefined ? { vapidKeys: ctx.vapidKeys } : {}),
  };
}

export function payloadText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(payloadText).join('');
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'message']) {
      const text = payloadText(record[key]);
      if (text !== '') return text;
    }
  }
  return '';
}

export function latestAssistantStreamText(store: OarStreamStore, sessionId: string): string {
  for (const record of [...store.readAll(sessionId)].reverse()) {
    if (record.kind !== 'assistant') continue;
    const text = payloadText(record.payload).trim();
    if (text !== '') return text;
  }
  return '';
}

interface PendingWorkerControl {
  resolve: (body: MachineOarWorkerControlResultBody) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingWorkerControls: Record<string, PendingWorkerControl> = {};

export function resolvePendingWorkerControl(body: MachineOarWorkerControlResultBody): void {
  const pending = pendingWorkerControls[body.requestId];
  if (pending) {
    clearTimeout(pending.timer);
    delete pendingWorkerControls[body.requestId];
    pending.resolve(body);
  }
}

export interface WorkerControlSessionRow {
  readonly id: string;
  readonly teamId: string;
  readonly machineId: string | null;
  readonly runtime: string | null;
  readonly runEpoch: number;
  readonly runtimeSessionId: string | null;
}

export async function dispatchOarWorkerControlWithResult(
  ctx: AppContext,
  sessionId: string,
  payload: MachineOarWorkerControlAction,
  timeoutMs = 20_000,
  loadSession: (
    ctx: AppContext,
    sessionId: string,
  ) => WorkerControlSessionRow | undefined = sessionRow,
): Promise<MachineOarWorkerControlResultBody> {
  const row = loadSession(ctx, sessionId);
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
  const machineId = row.machineId;
  if (!machineId || !ctx.machineHub.isConnected(machineId)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
  if (typeof row.runtime === 'string' && !isHarnessRuntime(row.runtime)) {
    throw new HttpError(409, `Session runtime "${row.runtime}" is no longer supported`);
  }
  const requestId = `ctrl-${randomUUID()}`;
  const event = machineOarWorkerControlEventSchema.parse({
    type: 'oar.worker.control',
    requestId,
    sessionId,
    runEpoch: row.runEpoch,
    ...(row.runtime ? { runtime: row.runtime } : {}),
    ...(row.runtimeSessionId ? { runtimeSessionId: row.runtimeSessionId } : {}),
    payload,
  });
  return new Promise<MachineOarWorkerControlResultBody>((resolve, reject) => {
    const timer = setTimeout(() => {
      delete pendingWorkerControls[requestId];
      reject(new HttpError(504, `OAR worker control ${payload.action} timed out`));
    }, timeoutMs);
    pendingWorkerControls[requestId] = { resolve, reject, timer };
    if (!ctx.machineHub.sendToMachine(machineId, event)) {
      clearTimeout(timer);
      delete pendingWorkerControls[requestId];
      reject(new HttpError(409, 'OAR runner is offline'));
    }
  });
}

export function sessionRow(ctx: AppContext, sessionId: string) {
  return ctx.db.select().from(session).where(eq(session.id, sessionId)).get();
}

export function machineRow(ctx: AppContext, machineId: string) {
  const row = ctx.db.select().from(machine).where(eq(machine.id, machineId)).all()[0];
  if (!row) throw new HttpError(401, 'unauthorized');
  return row;
}

export function machineSession(ctx: AppContext, c: Context, sessionId: string) {
  const machineId = c.get('authenticatedMachineId');
  const row = sessionRow(ctx, sessionId);
  const runner = machineRow(ctx, machineId);
  if (!row || row.teamId !== runner.teamId || row.machineId !== runner.id) {
    throw new HttpError(404, `OAR session ${sessionId} not found`, undefined, {
      code: CLIENT_ERROR_CODES.sessionNotFound,
    });
  }
  return { row, runner };
}

export function assertThreadInTeam(ctx: AppContext, teamId: string, threadId: string): void {
  if (
    ctx.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, teamId)))
      .get() === undefined
  ) {
    throw new HttpError(404, 'thread not found');
  }
}

export function hostToolWorkerSession(
  ctx: AppContext,
  runner: { id: string; teamId: string },
  body: { sessionId: string; runEpoch: number },
) {
  if (!getRoleProfile('worker').supportsHostTools) {
    throw new HttpError(403, 'Role "worker" does not support host tools');
  }
  const row = sessionRow(ctx, body.sessionId);
  if (row?.kind !== 'worker' || row.teamId !== runner.teamId || row.machineId !== runner.id) {
    throw new HttpError(404, `OAR session ${body.sessionId} not found`, undefined, {
      code: CLIENT_ERROR_CODES.sessionNotFound,
    });
  }
  admitOarSessionWrite(row, body.runEpoch);
  return row;
}

export function appendError(error: unknown): never {
  if (error instanceof StreamSequenceConflictError) {
    throw new HttpError(409, error.message, 'stream_sequence_conflict');
  }
  if (error instanceof StreamSequenceGapError) {
    throw new HttpError(409, error.message, 'stream_sequence_gap', {
      expectedSeq: error.expectedSeq,
      actualSeq: error.actualSeq,
    });
  }
  throw error;
}
