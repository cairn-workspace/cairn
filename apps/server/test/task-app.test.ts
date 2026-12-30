import {
  MACHINE_API_ROUTES,
  type MachineStreamEvent,
  machineApiPath,
  TASK_APP_STATUSES,
  type TaskApp,
  type TaskAppReport,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { artifactNote, session as sessionTable, todo } from '../src/db/schema.js';
import { listReclaimableMachineWorkspaces } from '../src/machines/machine-workspaces.js';
import { settleFixedTaskApp } from '../src/services/tasks/task-apps.js';
import {
  bootServer,
  insertMachine,
  machineToken,
  postProject,
  req,
  type TestServer,
} from './helpers.js';

const HOUR = 60 * 60_000;
const offer = { name: 'Shop', command: 'pnpm dev --port $PORT', cwd: '/tmp/shop' };

let s: TestServer;
let machineId: string;
let token: string;
let todoId: string;
let workerId: string;
let sent: MachineStreamEvent[];
let disconnect: () => void;

const post = (path: string, body: unknown) =>
  s.app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const offerApp = (app: object = offer) =>
  post(MACHINE_API_ROUTES.oarApp, { sessionId: workerId, runEpoch: 1, app });
const act = (action: string) => req(s.app, 'POST', `/api/todos/${todoId}/app`, { action });
const app = (): TaskApp => {
  const row = s.db.select({ app: todo.app }).from(todo).where(eq(todo.id, todoId)).get();
  if (!row?.app) throw new Error('no app');
  return row.app;
};
const report = (state: Omit<TaskAppReport, 'todoId' | 'startedAt'>, startedAt = app().startedAt) =>
  post(MACHINE_API_ROUTES.apps, { apps: [{ todoId, startedAt, ...state }], complete: false });
const sentTypes = () => sent.map((event) => event.type).filter((type) => type.includes('.app.'));

beforeEach(async () => {
  s = bootServer({});
  machineId = insertMachine(s, { name: 'app-runner' });
  token = machineToken(s, machineId);
  sent = [];
  disconnect = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    sent.push(event as MachineStreamEvent);
  });
  const projectId = await postProject(s.app, 'app-proj');
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Shop',
    spec: 'Build a shop',
  });
  todoId = ((await created.json()) as { id: string }).id;
  workerId = `ws_${todoId}`;
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: workerId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId,
      projectId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db.update(todo).set({ latestBuildId: workerId }).where(eq(todo.id, todoId)).run();
});

afterEach(() => {
  disconnect();
  s.dispose();
});

describe('the web app of a task', () => {
  test('offer, start, running and stop reach the owner and the runner', async () => {
    expect((await offerApp()).status).toBe(200);
    const record = (await (await req(s.app, 'GET', `/api/todos/${todoId}`)).json()) as {
      app?: TaskApp;
    };
    expect(record.app).toMatchObject({ ...offer, status: 'ready', machineId, startedAt: null });
    expect(sentTypes()).toEqual([]);

    expect((await act('start')).status).toBe(200);
    expect(app().status).toBe('starting');
    expect(sent.at(-1)).toMatchObject({ type: 'machine.app.start', todoId, app: offer });

    expect((await report({ status: 'running', port: 41_000 })).status).toBe(200);
    expect(app()).toMatchObject({ status: 'running', port: 41_000 });

    await act('keep');
    await act('stop');
    expect(sentTypes()).toEqual(['machine.app.start', 'machine.app.keep', 'machine.app.stop']);
    expect(app().status).toBe('stopped');
    expect(app().port).toBeUndefined();
  });

  test.each(TASK_APP_STATUSES)(
    'the runner can report %s and the owner reads it',
    async (status) => {
      await offerApp();
      await act('start');
      expect((await report({ status })).status).toBe(200);
      expect(app().status).toBe(status);
    },
  );

  test('the icon of the app stays after a stop and when it is offered again', async () => {
    const icon = 'data:image/png;base64,aWNvbg==';
    await offerApp();
    await act('start');
    await report({ status: 'running', port: 41_000 });
    expect(app().icon).toBeUndefined();
    await report({ status: 'running', port: 41_000, icon });
    await act('stop');
    expect(app()).toMatchObject({ status: 'stopped', icon });
    await offerApp();
    expect(app()).toMatchObject({ status: 'ready', icon });
  });

  test('a late report of an earlier start or after a stop changes nothing', async () => {
    await offerApp();
    await act('start');
    await report({ status: 'running', port: 41_000 }, 1);
    expect(app().status).toBe('starting');
    await act('stop');
    await report({ status: 'running', port: 41_000 });
    expect(app().status).toBe('stopped');
  });

  test('another computer cannot report or offer for this task', async () => {
    await offerApp();
    await act('start');
    const other = insertMachine(s, { name: 'other' });
    token = machineToken(s, other);
    await report({ status: 'running', port: 41_000 });
    expect(app().status).toBe('starting');
    expect((await offerApp()).status).toBeGreaterThanOrEqual(400);
    expect(app().machineId).toBe(machineId);
  });

  test('a restarted runner that knows nothing turns a live app into stopped', async () => {
    await offerApp();
    await act('start');
    await report({ status: 'running', port: 41_000 });
    await post(MACHINE_API_ROUTES.apps, { apps: [], complete: true });
    expect(app().status).toBe('stopped');
  });

  test('a stop the runner missed is sent again when the app still reports itself live', async () => {
    await offerApp();
    await act('start');
    await act('stop');
    await report({ status: 'starting', step: 'start' });
    expect(app().status).toBe('stopped');
    expect(sentTypes()).toEqual(['machine.app.start', 'machine.app.stop', 'machine.app.stop']);
  });

  test('a start the runner missed does not stay on starting', async () => {
    await offerApp();
    await act('start');
    const first = app().startedAt ?? 0;
    await act('stop');
    await act('start');
    const full = { apps: [{ todoId, startedAt: first, status: 'running' }], complete: true };
    await post(MACHINE_API_ROUTES.apps, full);
    expect(app().status).toBe('stopped');
    expect(sentTypes().at(-1)).toBe('machine.app.stop');
  });

  test('a late live report of an earlier start never stops the new one', async () => {
    await offerApp();
    await act('start');
    const first = app().startedAt ?? 0;
    await act('stop');
    await act('start');
    await report({ status: 'running', port: 41_000 }, first);
    expect(app().status).toBe('starting');
    expect(sentTypes().at(-1)).toBe('machine.app.start');
  });

  test('an offline computer refuses the start and keeps the state', async () => {
    await offerApp();
    disconnect();
    expect((await act('start')).status).toBe(409);
    expect(app().status).toBe('ready');
  });

  test('a fixed app starts again when offered, or when the turn ends without an offer', async () => {
    await offerApp();
    await act('start');
    const failure = { kind: 'exited' as const, reason: 'Error: boom', output: ['Error: boom'] };
    await report({ status: 'failed', failure });
    await act('fix');
    expect(app()).toMatchObject({ status: 'fixing', failure });
    await offerApp({ ...offer, command: 'pnpm start' });
    expect(app()).toMatchObject({ status: 'starting', command: 'pnpm start' });
    expect(app().failure).toBeUndefined();

    await report({ status: 'failed', failure });
    await act('fix');
    settleFixedTaskApp(s.ctx, workerId, 'completed');
    expect(app().status).toBe('starting');

    await report({ status: 'failed', failure });
    await act('fix');
    settleFixedTaskApp(s.ctx, workerId, 'ended');
    expect(app()).toMatchObject({ status: 'failed', failure });
  });

  test('offering a running app again restarts it', async () => {
    await offerApp();
    await act('start');
    await report({ status: 'running', port: 41_000 });
    await offerApp();
    expect(app().status).toBe('starting');
    expect(sentTypes()).toEqual(['machine.app.start', 'machine.app.start']);
  });

  test('a note on the app is kept for its task and handled once the task answered', async () => {
    const note = {
      scopeKey: `app:${todoId}`,
      fileName: 'Shop',
      versionLabel: null,
      n: 1,
      anchor: { kind: 'point', x: 0.5, y: 0.5 },
      body: 'Bigger total',
      token: `![Note 1](attachment:${s.team.id}/crop.png)`,
      route: { kind: 'composer' },
    };
    const notes = `/api/teams/${s.team.id}/artifact-notes`;
    expect((await req(s.app, 'POST', notes, note)).status).toBe(404);
    await offerApp();
    const made = await req(s.app, 'POST', notes, note);
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const status = async () =>
      ((await (await req(s.app, 'GET', notes)).json()) as { status: string }[])[0]?.status;
    expect(await status()).toBe('draft');
    s.db.update(artifactNote).set({ sentAt: 10 }).where(eq(artifactNote.id, id)).run();
    expect(await status()).toBe('sent');
    s.db
      .update(sessionTable)
      .set({ status: 'completed', updatedAt: 20 })
      .where(eq(sessionTable.id, workerId))
      .run();
    expect(await status()).toBe('handled');
  });

  test('archiving the task stops the app', async () => {
    await offerApp();
    await act('start');
    await report({ status: 'running', port: 41_000 });
    expect((await req(s.app, 'POST', `/api/todos/${todoId}/archive`)).status).toBe(200);
    expect(sentTypes()).toEqual(['machine.app.start', 'machine.app.stop']);
    expect(app().status).toBe('stopped');
  });

  test('the output of the running app comes from its computer', async () => {
    await offerApp();
    const reading = req(s.app, 'GET', `/api/todos/${todoId}/app/output`);
    await expect.poll(() => sent.at(-1)?.type).toBe('machine.app.output');
    const asked = sent.at(-1) as Extract<MachineStreamEvent, { type: 'machine.app.output' }>;
    const reply = await post(machineApiPath.appOutput(asked.requestId), {
      connectionId: s.machineHub.connectionId(machineId),
      result: { lines: ['ready'] },
    });
    expect(reply.status).toBe(200);
    expect(await (await reading).json()).toEqual({ lines: ['ready'] });
  });

  test('a pushed worktree with an app outlives the two-hour window, not three days', async () => {
    await offerApp();
    const now = Date.now();
    s.db
      .update(sessionTable)
      .set({ status: 'completed', updatedAt: now })
      .where(eq(sessionTable.id, workerId))
      .run();
    s.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, todoId)).run();
    const reclaimable = (at: number) =>
      listReclaimableMachineWorkspaces(s.db, {
        teamId: s.team.id,
        machineId,
        conversationIds: [workerId],
        hasRequiredGitReceipt: () => true,
        now: at,
      });
    expect(reclaimable(now + 5 * HOUR)).toEqual([]);
    expect(reclaimable(now + 80 * HOUR)).toEqual([workerId]);
  });

  test('a live app report for a deleted todo is stopped instead of orphaned', async () => {
    const res = await post(MACHINE_API_ROUTES.apps, {
      complete: true,
      apps: [
        {
          todoId: 'todo-deleted-orphan',
          status: 'running',
          startedAt: Date.now(),
          port: 41_300,
        },
      ],
    });
    expect(res.status).toBe(200);
    expect(sent).toContainEqual({
      type: 'machine.app.stop',
      todoId: 'todo-deleted-orphan',
    });
  });
});
