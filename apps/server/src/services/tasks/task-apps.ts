import {
  isTaskAppLive,
  type TaskApp,
  type TaskAppAction,
  type TaskAppOffer,
  type TaskAppOutput,
  type TaskAppsReportBody,
} from '@cairn/shared';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import { type RunnerReplyHub, requestRunnerReply } from '../../machines/runner-replies.js';
import { getTodo, type TodoDeps } from './todo-read.js';

const OUTPUT_TIMEOUT_MS = 5_000;

type AppChannel = Pick<MachineWakeHub, 'sendToMachine'>;
type AppDeps = Omit<TodoDeps, 'machineHub'>;
type TaskAppDeps = AppDeps & { machineHub: AppChannel };
type TaskAppStopDeps = AppDeps & { machineHub?: AppChannel | undefined };

function appOf(deps: Pick<TodoDeps, 'db'>, todoId: string): TaskApp | null {
  const row = deps.db.select({ app: todo.app }).from(todo).where(eq(todo.id, todoId)).get();
  return row?.app ?? null;
}

function saveApp(deps: AppDeps, todoId: string, app: TaskApp): void {
  deps.db.update(todo).set({ app }).where(eq(todo.id, todoId)).run();
  const record = getTodo(deps, todoId);
  if (record) deps.hub.publishTodoDoc(record.teamId, record);
}

function settled(app: TaskApp): Omit<TaskApp, 'step' | 'port' | 'failure'> {
  const { step: _step, port: _port, failure: _failure, ...rest } = app;
  return rest;
}

function startApp(deps: TaskAppDeps, todoId: string, app: TaskApp): void {
  const { name, command, setup, cwd } = app;
  const startedAt = Math.max(nowMs(), (app.startedAt ?? 0) + 1);
  const sent = deps.machineHub.sendToMachine(app.machineId, {
    type: 'machine.app.start',
    todoId,
    sessionId: app.sessionId,
    startedAt,
    app: { name, command, cwd, ...(setup !== undefined ? { setup } : {}) },
  });
  if (!sent) throw new HttpError(409, 'the computer that has this app is offline', 'offline');
  saveApp(deps, todoId, { ...settled(app), status: 'starting', startedAt });
}

export function offerTaskApp(
  deps: TaskAppDeps,
  input: { todoId: string; machineId: string; sessionId: string; offer: TaskAppOffer },
): TaskApp {
  const before = appOf(deps, input.todoId);
  const live = before !== null && isTaskAppLive(before.status);
  if (before !== null && live && before.machineId !== input.machineId) {
    deps.machineHub.sendToMachine(before.machineId, {
      type: 'machine.app.stop',
      todoId: input.todoId,
    });
  }
  const app: TaskApp = {
    ...input.offer,
    status: 'ready',
    machineId: input.machineId,
    sessionId: input.sessionId,
    offeredAt: nowMs(),
    startedAt: before?.startedAt ?? null,
    ...(before?.icon === undefined ? {} : { icon: before.icon }),
  };
  if (live || before?.status === 'fixing') startApp(deps, input.todoId, app);
  else saveApp(deps, input.todoId, app);
  return appOf(deps, input.todoId) ?? app;
}

export function actOnTaskApp(deps: TaskAppDeps, todoId: string, action: TaskAppAction): void {
  const app = appOf(deps, todoId);
  if (app === null) throw notFound(`app of todo ${todoId}`);
  switch (action) {
    case 'start':
      if (!isTaskAppLive(app.status)) startApp(deps, todoId, app);
      return;
    case 'fix':
      if (app.status === 'failed') saveApp(deps, todoId, { ...app, status: 'fixing' });
      return;
    case 'keep':
      if (isTaskAppLive(app.status)) {
        deps.machineHub.sendToMachine(app.machineId, { type: 'machine.app.keep', todoId });
      }
      return;
    case 'stop':
      stopTaskAppIfLive(deps, todoId);
  }
}

export function stopTaskAppIfLive(deps: TaskAppStopDeps, todoId: string): void {
  const app = appOf(deps, todoId);
  if (app === null || !isTaskAppLive(app.status)) return;
  deps.machineHub?.sendToMachine(app.machineId, { type: 'machine.app.stop', todoId });
  saveApp(deps, todoId, { ...settled(app), status: 'stopped' });
}

export function stopProjectTaskAppsIfLive(
  deps: { db: Db; machineHub?: AppChannel | undefined },
  teamId: string,
  projectId: string,
): string[] {
  const rows = deps.db
    .select({ id: todo.id, app: todo.app })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.projectId, projectId), isNotNull(todo.app)))
    .all();
  const stopped: string[] = [];
  for (const row of rows) {
    if (row.app === null || !isTaskAppLive(row.app.status)) continue;
    deps.machineHub?.sendToMachine(row.app.machineId, {
      type: 'machine.app.stop',
      todoId: row.id,
    });
    deps.db
      .update(todo)
      .set({ app: { ...settled(row.app), status: 'stopped' } })
      .where(eq(todo.id, row.id))
      .run();
    stopped.push(row.id);
  }
  return stopped;
}

export function settleFixedTaskApp(
  deps: TaskAppDeps,
  sessionId: string,
  outcome: 'completed' | 'ended',
): void {
  const row = deps.db
    .select({ id: todo.id, app: todo.app })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  if (row === undefined || row.app === null || row.app.status !== 'fixing') return;
  if (outcome === 'completed') {
    try {
      startApp(deps, row.id, row.app);
      return;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
  saveApp(deps, row.id, { ...row.app, status: 'failed' });
}

export function applyTaskAppReports(
  deps: TaskAppDeps,
  machine: { id: string; teamId: string },
  body: TaskAppsReportBody,
): void {
  const reports = new Map(body.apps.map((report) => [report.todoId, report]));
  const rows = deps.db
    .select({ id: todo.id, app: todo.app })
    .from(todo)
    .where(and(eq(todo.teamId, machine.teamId), isNotNull(todo.app)))
    .all();
  const knownTodoIds = new Set(rows.map((row) => row.id));
  for (const { id, app } of rows) {
    if (app === null) continue;
    const report = reports.get(id);
    const live = report !== undefined && isTaskAppLive(report.status);
    let wanted = app.machineId === machine.id && isTaskAppLive(app.status);
    if (app.machineId === machine.id && report?.startedAt === app.startedAt) {
      if (app.status !== 'stopped' || !live) {
        const { todoId: _todoId, ...state } = report;
        saveApp(deps, id, { ...settled(app), ...state });
        continue;
      }
    } else if (wanted && body.complete) {
      saveApp(deps, id, { ...settled(app), status: 'stopped' });
      wanted = false;
    }
    if (live && !wanted) {
      deps.machineHub.sendToMachine(machine.id, { type: 'machine.app.stop', todoId: id });
    }
  }
  for (const report of body.apps) {
    if (isTaskAppLive(report.status) && !knownTodoIds.has(report.todoId)) {
      deps.machineHub.sendToMachine(machine.id, {
        type: 'machine.app.stop',
        todoId: report.todoId,
      });
    }
  }
}

export async function readTaskAppOutput(
  deps: Pick<TodoDeps, 'db'> & { machineHub: RunnerReplyHub },
  todoId: string,
): Promise<TaskAppOutput> {
  const app = appOf(deps, todoId);
  if (app === null) throw notFound(`app of todo ${todoId}`);
  const outcome = await requestRunnerReply<TaskAppOutput, { status: 'timeout' }>(
    deps.machineHub,
    app.machineId,
    'app-output',
    { type: 'machine.app.output', todoId },
    { ms: OUTPUT_TIMEOUT_MS, outcome: { status: 'timeout' } },
  );
  if ('lines' in outcome) return outcome;
  if (outcome.status === 'offline') {
    throw new HttpError(409, 'the computer that has this app is offline', 'offline');
  }
  throw new HttpError(504, 'the computer that has this app did not answer');
}
