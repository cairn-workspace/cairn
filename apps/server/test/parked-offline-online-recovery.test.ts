import { type MachineStreamEvent, MIN_SUPPORTED_RUNNER_PROTOCOL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chiefThread,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { sweepOfflineRunners } from '../src/services/machines/runner-offline.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { sendBuildSteer } from '../src/services/tasks/build-steer.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function seedCoordinatorThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

describe('parked_offline recovery when an online runner holds, streams, or admits a worker', () => {
  test('POST /api/machine/presence holding a parked_offline epoch restores live status in place and publishes cleared waitingOn', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'held-mac-mini' });
    const token = machineToken(s, machineId);
    const project = ensureResearchProject(s.db, s.team.id);

    const activeWorker = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    s.db
      .update(sessionTable)
      .set({ status: 'active' })
      .where(eq(sessionTable.id, activeWorker.id))
      .run();
    const activeTask = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: project.id,
      title: 'Active worker across brief offline',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: activeWorker.id })
      .where(eq(todoTable.id, activeTask.id))
      .run();

    const openingWorker = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const openingTask = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: project.id,
      title: 'Opening worker across brief offline',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: openingWorker.id })
      .where(eq(todoTable.id, openingTask.id))
      .run();

    s.db
      .update(machineTable)
      .set({ online: false, lastSeenAt: 1_000 })
      .where(eq(machineTable.id, machineId))
      .run();
    sweepOfflineRunners(s.svc, 1_000 + 2 * 60_000 + 1);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, activeWorker.id)).get()?.status,
    ).toBe('parked_offline');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, openingWorker.id)).get()?.status,
    ).toBe('parked_offline');
    expect(getTodo(s.svc, activeTask.id)).toMatchObject({
      section: 'up_next',
      waitingOn: { on: 'machine' },
    });

    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const published = vi.spyOn(s.hub, 'publishTodoDoc');

    const presenceRes = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        bootId: 'boot-reconnect-1',
        held: [
          { sessionId: activeWorker.id, runEpoch: 1, phase: 'active' },
          { sessionId: openingWorker.id, runEpoch: 1, phase: 'opening' },
        ],
      }),
    });
    expect(presenceRes.status).toBe(200);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, activeWorker.id)).get(),
    ).toMatchObject({ status: 'active', runEpoch: 1, dispatchLossCount: 0 });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, openingWorker.id)).get(),
    ).toMatchObject({ status: 'opening', runEpoch: 1, dispatchLossCount: 0 });

    const activeTodo = getTodo(s.svc, activeTask.id);
    expect(activeTodo).toMatchObject({ section: 'working' });
    expect(activeTodo?.waitingOn).toBeUndefined();
    const openingTodo = getTodo(s.svc, openingTask.id);
    expect(openingTodo).toMatchObject({ section: 'working' });
    expect(openingTodo?.waitingOn).toBeUndefined();
    const publishedTodos = published.mock.calls.map((call) => call[1]);
    expect(
      publishedTodos.some(
        (record) => record.id === activeTask.id && record.waitingOn === undefined,
      ),
    ).toBe(true);
    expect(
      publishedTodos.some(
        (record) => record.id === openingTask.id && record.waitingOn === undefined,
      ),
    ).toBe(true);
  });

  test('POST /api/machine/oar/sessions/:id/append unparks a parked_offline worker and publishes cleared waitingOn', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'streaming-mac-mini' });
    const token = machineToken(s, machineId);
    const project = ensureResearchProject(s.db, s.team.id);

    const worker = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const task = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: project.id,
      title: 'Live stream clears parked_offline',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: worker.id })
      .where(eq(todoTable.id, task.id))
      .run();
    s.db
      .update(sessionTable)
      .set({ status: 'parked_offline' })
      .where(eq(sessionTable.id, worker.id))
      .run();
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const published = vi.spyOn(s.hub, 'publishTodoDoc');

    const appendRes = await s.app.request(`/api/machine/oar/sessions/${worker.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: worker.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'assistant',
            payload: { text: 'still running' },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, worker.id)).get(),
    ).toMatchObject({ status: 'active', runEpoch: 1, dispatchLossCount: 0 });
    const liveTodo = getTodo(s.svc, task.id);
    expect(liveTodo).toMatchObject({ section: 'working' });
    expect(liveTodo?.waitingOn).toBeUndefined();
    expect(
      published.mock.calls.some(
        ([, record]) => record.id === task.id && record.waitingOn === undefined,
      ),
    ).toBe(true);
  });

  test('POST /api/machine/presence wakes unassigned parked_offline workers once a connected runner reports in-window capabilities', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-presence-window-resume';
    seedCoordinatorThread(s, threadId);
    const project = ensureResearchProject(s.db, s.team.id);

    const machineId = insertMachine(s, { name: 'updating-mac-mini' });
    const token = machineToken(s, machineId);
    s.db
      .update(machineTable)
      .set({
        online: false,
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 0,
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const dispatched = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-session-window-resume',
      projectId: project.id,
    }).invoke({
      title: 'Queued while runner protocol catches up',
      prompt: 'Resume as soon as presence reports in-window capabilities',
      projectId: project.id,
    })) as {
      id: string;
      status: string;
      workerSessionId: string;
      machineId: string | null;
    };

    expect(dispatched.status).toBe('parked_offline');
    expect(dispatched.machineId).toBeNull();

    const events: MachineStreamEvent[] = [];
    const streamCtrl = new AbortController();
    disposables.push(() => streamCtrl.abort());
    const streamRes = await s.app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${token}` },
      signal: streamCtrl.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readFrame = async () => {
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        const next = await Promise.race([
          reader.read(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
        ]);
        if (next === null || next.done) break;
        buf += decoder.decode(next.value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data:')) {
              events.push(JSON.parse(line.slice(5).trim()) as MachineStreamEvent);
            }
          }
          idx = buf.indexOf('\n\n');
        }
        if (events.some((event) => event.type === 'hello')) break;
      }
    };
    await readFrame();
    const connectionId = s.machineHub.connectionId(machineId);

    expect(events.filter((event) => event.type === 'oar.worker')).toHaveLength(0);
    expect(getTodo(s.svc, dispatched.id)).toMatchObject({
      waitingOn: { on: 'machine' },
    });

    const published = vi.spyOn(s.hub, 'publishTodoDoc');
    const presenceRes = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        connectionId,
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
        },
      }),
    });
    expect(presenceRes.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    while (buf.length >= 0) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
      ]);
      if (next === null || next.done) break;
      buf += decoder.decode(next.value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            events.push(JSON.parse(line.slice(5).trim()) as MachineStreamEvent);
          }
        }
        idx = buf.indexOf('\n\n');
      }
      if (events.some((event) => event.type === 'oar.worker')) break;
    }
    reader.releaseLock();

    const workerEvents = events.filter((event) => event.type === 'oar.worker');
    expect(workerEvents).toHaveLength(1);
    expect(workerEvents[0]).toMatchObject({
      type: 'oar.worker',
      sessionId: dispatched.workerSessionId,
    });

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, dispatched.workerSessionId)).get(),
    ).toMatchObject({ status: 'opening', machineId });
    const resumedTodo = getTodo(s.svc, dispatched.id);
    expect(resumedTodo).toMatchObject({ phase: 'building', section: 'working' });
    expect(resumedTodo?.waitingOn).toBeUndefined();
    expect(
      published.mock.calls.some(
        ([, record]) => record.id === dispatched.id && record.waitingOn === undefined,
      ),
    ).toBe(true);
  });

  test('Coordinator steer_task and sendBuildSteer queue follow-ups onto unassigned parked_offline workers before runner reconnects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const threadId = 'chief-thread-parked-steer';
    seedCoordinatorThread(s, threadId);
    const project = ensureResearchProject(s.db, s.team.id);

    const machineId = insertMachine(s, { name: 'delayed-mac-mini' });
    const token = machineToken(s, machineId);
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();

    const dispatched = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-session-parked-steer',
      projectId: project.id,
    }).invoke({
      title: 'Offline login button color task',
      prompt: 'Change login primary button to blue.',
      projectId: project.id,
    })) as {
      id: string;
      status: string;
      workerSessionId: string;
      machineId: string | null;
    };

    expect(dispatched.status).toBe('parked_offline');
    expect(dispatched.machineId).toBeNull();

    const steerTool = testCoordinatorMcpTool(s, 'steer_task', {
      threadId,
      sessionId: 'coord-session-parked-steer',
      projectId: project.id,
    });
    const steerRes = (await steerTool.invoke({
      todoId: dispatched.id,
      text: '更正：主按钮不要蓝色，改成绿色。',
      clientMessageId: 'parked-steer-idem-1',
    })) as { ok: boolean; mode: string; sessionId: string; summary: string };

    expect(steerRes).toMatchObject({
      ok: true,
      mode: 'followup_queued',
      sessionId: dispatched.workerSessionId,
    });

    await steerTool.invoke({
      todoId: dispatched.id,
      text: '更正：主按钮不要蓝色，改成绿色。',
      clientMessageId: 'parked-steer-idem-1',
    });

    await sendBuildSteer(
      s.svc,
      dispatched.workerSessionId,
      { content: '补充：顺便检查移动端按钮间距。', clientMessageId: 'build-steer-parked-1' },
      { human: true },
    );

    const events: MachineStreamEvent[] = [];
    const streamCtrl = new AbortController();
    disposables.push(() => streamCtrl.abort());
    const streamRes = await s.app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${token}` },
      signal: streamCtrl.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
      ]);
      if (next === null || next.done) break;
      buf += decoder.decode(next.value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            events.push(JSON.parse(line.slice(5).trim()) as MachineStreamEvent);
          }
        }
        idx = buf.indexOf('\n\n');
      }
      if (events.some((event) => event.type === 'oar.worker')) break;
    }
    reader.releaseLock();

    const workerEvents = events.filter((event) => event.type === 'oar.worker');
    expect(workerEvents).toHaveLength(1);
    const workerPrompt = String((workerEvents[0] as { prompt?: string }).prompt ?? '');
    expect(workerPrompt).toContain('Change login primary button to blue.');
    expect(workerPrompt.match(/更正：主按钮不要蓝色，改成绿色。/g)).toHaveLength(1);
    expect(workerPrompt).toContain('补充：顺便检查移动端按钮间距。');

    const records = oarStreamStoreOf(s.ctx).readAll(dispatched.workerSessionId);
    expect(
      records.some(
        (r) =>
          r.kind === 'user' &&
          (r.payload as { text?: string })?.text?.includes('更正：主按钮不要蓝色，改成绿色。'),
      ),
    ).toBe(true);
  });
});
