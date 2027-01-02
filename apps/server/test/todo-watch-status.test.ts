import { MACHINE_API_ROUTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project, schedule, session as sessionTable, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { renderWakeState } from '../src/runtime/coordinator/wake-state.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import {
  settleOarWorkerTodoStopped,
  syncOarWorkerTodoStatus,
} from '../src/runtime/oar/oar-worker-todo-sync.js';
import { getTodo } from '../src/runtime/tasks/todos.js';
import {
  listActivePrSubscriptionTargets,
  pollPrSubscriptionTargets,
} from '../src/state/schedules/pr-subscription-poll.js';
import { createScheduler } from '../src/state/schedules/scheduler.js';
import {
  bootServer,
  insertMachine,
  machineToken,
  postProject,
  req,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];

function boot() {
  const s = bootServer({});
  const machineId = insertMachine(s, { name: 'watch-status-runner' });
  const token = machineToken(s, machineId);
  servers.push(s);
  return { s, machineId, token };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupTask(s: TestServer, machineId: string, name: string, status = 'warm_idle') {
  const projectId = await postProject(s.app, name);
  s.db
    .update(project)
    .set({ repoKind: 'github', githubRepo: 'acme/watch' })
    .where(eq(project.id, projectId))
    .run();
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: `Task ${name}`,
    spec: 'Wait on watch truthfully',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  const workerId = `ws_${todoId}`;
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
      status: status as 'warm_idle' | 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .update(todo)
    .set({ phase: 'building', latestBuildId: workerId })
    .where(eq(todo.id, todoId))
    .run();
  return { projectId, todoId, workerId };
}

function postMachine(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function subscribeTodoEvents(s: TestServer) {
  const published: Array<Record<string, unknown>> = [];
  let seq = 0;
  const unsubscribe = s.ctx.hub.subscribe(s.team.id, {
    nextSeq: () => ++seq,
    send: async (event: object) => {
      const ev = event as { type?: string; doc?: Record<string, unknown> };
      if (ev.type === 'todo' && ev.doc) published.push(ev.doc);
    },
  });
  return { published, unsubscribe };
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Todo watch status projection and lifecycle invariants', () => {
  test('projects active watch onto waitingOn, keeps section working, emits SSE, and clears on cancel', async () => {
    const { s, machineId, token } = boot();
    const taskA = await setupTask(s, machineId, 'watch-a', 'warm_idle');
    const taskB = await setupTask(s, machineId, 'watch-b', 'warm_idle');
    const { published, unsubscribe } = subscribeTodoEvents(s);
    try {
      const prRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: taskA.workerId,
        runEpoch: 1,
        prNumber: 9012,
        events: ['merged', 'check_failed'],
      });
      expect(prRes.status).toBe(200);
      const watch = (await prRes.json()) as { id: string };

      const recordA = getTodo(s.svc, taskA.todoId);
      const recordB = getTodo(s.svc, taskB.todoId);
      expect(recordA?.waitingOn).toEqual({
        on: 'watch',
        retryAt: null,
        watch: {
          id: watch.id,
          kind: 'pr',
          nextRunAt: null,
          prNumber: 9012,
          repo: 'acme/watch',
          events: ['merged', 'check_failed'],
        },
      });
      expect(recordA?.waitReason).toBe('system');
      expect(recordA?.section).toBe('working');
      // Multi-entity negative control: sibling task B stays untouched.
      expect(recordB?.waitingOn).toBeUndefined();
      expect(
        published.some(
          (doc) =>
            doc.id === taskA.todoId &&
            (doc.waitingOn as { on?: string } | undefined)?.on === 'watch',
        ),
      ).toBe(true);

      const cancelRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'cancel',
        sessionId: taskA.workerId,
        runEpoch: 1,
        watchId: watch.id,
      });
      expect(cancelRes.status).toBe(200);
      const afterCancel = getTodo(s.svc, taskA.todoId);
      expect(afterCancel?.waitingOn).toBeUndefined();
      expect(published.at(-1)?.id).toBe(taskA.todoId);
      expect(published.at(-1)?.waitingOn).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  test('hides waitingOn while worker is active, keeps phase building on completion, and survives idle disposal', async () => {
    const { s, machineId, token } = boot();
    const task = await setupTask(s, machineId, 'watch-life', 'active');
    const store = oarStreamStoreOf(s.ctx);

    const timerRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'timer',
      sessionId: task.workerId,
      runEpoch: 1,
      delaySeconds: 180,
      note: 'Check deploy again',
    });
    expect(timerRes.status).toBe(200);
    // Actively executing turn -> no waitingOn yet.
    expect(getTodo(s.svc, task.todoId)?.waitingOn).toBeUndefined();

    // Turn finishes -> session becomes completed; task stays building with waitingOn.on='watch'.
    await store.append({
      sessionId: task.workerId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'assistant',
          payload: { text: '已挂定时检查，稍后继续。' },
        },
      ],
    });
    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, task.workerId))
      .run();
    const afterComplete = await syncOarWorkerTodoStatus(
      { ...s.svc, store },
      { id: task.workerId, teamId: s.team.id, kind: 'worker', runEpoch: 1 },
      'completed',
      { fromStatus: 'active' },
    );
    expect(afterComplete?.phase).toBe('building');
    expect(afterComplete?.waitingOn?.on).toBe('watch');
    expect(afterComplete?.waitingOn?.watch?.kind).toBe('timer');

    // Coordinator wake prompt clearly reports active watch rather than completion.
    const wakeRows = s.db
      .select()
      .from((await import('../src/db/schema.js')).coordinatorInput)
      .all();
    const rendered = wakeRows.map((row) => renderWakeState(s.db, row.content)).join('\n');
    expect(rendered).toContain('NOT completed');
    expect(rendered).toContain('timer due at');

    // Idle cold disposal must NOT flip watching task to stopped.
    s.db
      .update(sessionTable)
      .set({ status: 'disposed' })
      .where(eq(sessionTable.id, task.workerId))
      .run();
    const afterDispose = await syncOarWorkerTodoStatus(
      { ...s.svc, store },
      { id: task.workerId, teamId: s.team.id, kind: 'worker', runEpoch: 1 },
      'disposed',
      { fromStatus: 'warm_idle' },
    );
    expect(afterDispose?.phase).toBe('building');
    expect(afterDispose?.waitingOn?.on).toBe('watch');

    // Explicit user stop disables the watch and moves task to stopped.
    const afterStop = settleOarWorkerTodoStopped(
      { ...s.svc, store },
      { id: task.workerId, teamId: s.team.id, kind: 'worker' },
    );
    expect(afterStop?.phase).toBe('stopped');
    expect(afterStop?.waitingOn).toBeUndefined();
    const sched = s.db.select().from(schedule).where(eq(schedule.todoId, task.todoId)).get();
    expect(sched?.enabled).toBe(false);
    expect(sched?.pausedReason).toBe('Stopped by user');
  });

  test('seeded randomized interleaving preserves watch/phase/waitingOn invariants', async () => {
    const { s, machineId, token } = boot();
    const task = await setupTask(s, machineId, 'watch-fuzz', 'warm_idle');
    const store = oarStreamStoreOf(s.ctx);
    const rng = mulberry32(20261231);
    let currentWatchId: string | null = null;
    let sessionStatus: 'warm_idle' | 'active' | 'completed' | 'disposed' = 'warm_idle';

    for (let step = 0; step < 30; step += 1) {
      const pick = rng();
      if (
        pick < 0.25 &&
        currentWatchId === null &&
        sessionStatus !== 'disposed' &&
        sessionStatus !== 'completed'
      ) {
        const res = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
          action: 'create',
          kind: 'webhook',
          sessionId: task.workerId,
          runEpoch: 1,
          note: `hook-${step}`,
        });
        expect(res.status).toBe(200);
        currentWatchId = ((await res.json()) as { id: string }).id;
      } else if (pick < 0.45 && currentWatchId !== null) {
        const res = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
          action: 'cancel',
          sessionId: task.workerId,
          runEpoch: 1,
          watchId: currentWatchId,
        });
        expect(res.status).toBe(200);
        currentWatchId = null;
      } else if (pick < 0.65) {
        sessionStatus = 'active';
        s.db
          .update(sessionTable)
          .set({ status: 'active' })
          .where(eq(sessionTable.id, task.workerId))
          .run();
        s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, task.todoId)).run();
      } else if (pick < 0.85) {
        const prev = sessionStatus;
        sessionStatus = 'completed';
        s.db
          .update(sessionTable)
          .set({ status: 'completed' })
          .where(eq(sessionTable.id, task.workerId))
          .run();
        await syncOarWorkerTodoStatus(
          { ...s.svc, store },
          { id: task.workerId, teamId: s.team.id, kind: 'worker', runEpoch: 1 },
          'completed',
          { fromStatus: prev },
        );
      } else {
        const prev = sessionStatus;
        sessionStatus = 'disposed';
        s.db
          .update(sessionTable)
          .set({ status: 'disposed' })
          .where(eq(sessionTable.id, task.workerId))
          .run();
        await syncOarWorkerTodoStatus(
          { ...s.svc, store },
          { id: task.workerId, teamId: s.team.id, kind: 'worker', runEpoch: 1 },
          'disposed',
          { fromStatus: prev },
        );
      }

      const snap = getTodo(s.svc, task.todoId)!;
      if (
        snap.phase === 'stopped' ||
        snap.phase === 'done' ||
        snap.phase === 'closed' ||
        snap.phase === 'failed'
      ) {
        expect(snap.waitingOn).toBeUndefined();
      } else if (currentWatchId !== null && sessionStatus !== 'active') {
        expect(snap.waitingOn?.on).toBe('watch');
        expect(snap.section).toBe('working');
      } else if (currentWatchId === null || sessionStatus === 'active') {
        expect(snap.waitingOn?.on).not.toBe('watch');
      }
    }
  });

  test('projects script watch onto waitingOn and clears waitingOn via SSE when the Worker is told that its PR was closed', async () => {
    const { s, machineId, token } = boot();
    const scriptTask = await setupTask(s, machineId, 'watch-script', 'warm_idle');
    const prTask = await setupTask(s, machineId, 'watch-pr-closed', 'warm_idle');
    const { published, unsubscribe } = subscribeTodoEvents(s);
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = () => true;
    try {
      const scriptRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: scriptTask.workerId,
        runEpoch: 1,
        command: 'echo ready',
        intervalSeconds: 15,
        timeoutSeconds: 120,
      });
      expect(scriptRes.status).toBe(200);
      const scriptWatch = (await scriptRes.json()) as { id: string };
      expect(getTodo(s.svc, scriptTask.todoId)?.waitingOn).toMatchObject({
        on: 'watch',
        watch: { id: scriptWatch.id, kind: 'script' },
      });

      const prRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'pr',
        sessionId: prTask.workerId,
        runEpoch: 1,
        prNumber: 9099,
        events: ['merged', 'checks_passed'],
      });
      expect(prRes.status).toBe(200);
      expect(getTodo(s.svc, prTask.todoId)?.waitingOn?.on).toBe('watch');

      published.length = 0;
      const targets = listActivePrSubscriptionTargets(s.db, s.team.id);
      expect(targets.some((t) => t.prNumber === 9099)).toBe(true);
      await pollPrSubscriptionTargets({
        db: s.db,
        hub: s.ctx.hub,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              number: 9099,
              state: 'closed',
              merged: false,
              title: 'Closed without merge',
              html_url: 'https://github.com/acme/watch/pull/9099',
              head: { sha: 'abcdef1234567890' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        getToken: async () => null,
        targets,
        caches: {
          pulls: new Map(),
          checks: new Map(),
          queueExits: new Map(),
          issueComments: new Map(),
          reviews: new Map(),
          reviewComments: new Map(),
        },
        sweepPulls: new Map(),
        sweepChecks: new Map(),
        now: Date.now(),
        tally: { watched: 0, read: 0, notModified: 0, unreadable: 0 },
      });
      await createScheduler(
        { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
        { tickMs: 60_000 },
      ).tick(Date.now() + 1_000);

      expect(getTodo(s.svc, prTask.todoId)?.waitingOn).toBeUndefined();
      expect(published.some((doc) => doc.id === prTask.todoId && doc.waitingOn === undefined)).toBe(
        true,
      );
    } finally {
      unsubscribe();
    }
  });
});
