import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  imConnection,
  imTurnOrigin,
  machine as machineTable,
  notification,
  project,
  schedule,
  session,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-mode.js';
import type { ChiefDeps } from '../src/services/coordinator/coordinator-store.js';
import { addChiefWatch, ensureChief } from '../src/services/coordinator/service.js';
import { renderWakeState } from '../src/services/coordinator/wake-state.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  clearWorkerWakeCoalesceTimers,
  enqueueCoalescedWorkerWake,
  OAR_COALESCED_WAKE_MAX_CHARS,
} from '../src/services/oar/oar-worker-wake-coalesce.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { recordClientPresence } from '../src/services/tasks/thread-presence.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-t31-2b-2c-2a';

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function chiefDepsOf(server: TestServer): ChiefDeps {
  return {
    db: server.db,
    hub: server.hub,
    user: server.user,
  };
}

function insertThread(
  server: TestServer,
  chiefId: string,
  threadId: string,
  projectId: string | null = null,
): void {
  const now = Date.now();
  server.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: server.user.id,
      teamId: server.team.id,
      projectId,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
}

afterEach(() => {
  clearWorkerWakeCoalesceTimers();
  setCoordinatorWake(() => {});
});

describe('2B: routes-oar-streams notification restraint & oarLifecycleTargetOf', () => {
  test('waiting_question and rate_limited resolve todo metadata instead of OAR worker session', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(server, { name: 'm1' });
    const projId = 'proj-2b-1';
    server.db
      .insert(project)
      .values({ id: projId, name: 'Proj 2B', teamId: server.team.id, localPath: '/tmp/proj-2b' })
      .run();

    const store = new OarStreamStore({ db: server.db, streamsDir: `${server.homeDir}/streams` });
    const sess = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const todoId = 'todo-2b-meta';
    server.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: server.team.id,
        projectId: projId,
        title: 'Fix payment webhook race',
        phase: 'building',
        phaseAt: Date.now(),
        seqNum: 42,
        latestBuildId: sess.id,
      })
      .run();

    const mToken = machineToken(server, machineId);
    const seenTypes: string[] = [];
    for (const status of ['waiting_question', 'rate_limited'] as const) {
      const res = await server.app.request(`/api/machine/oar/sessions/${sess.id}/status`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sessionId: sess.id, runEpoch: 1, status }),
      });
      expect(res.status).toBe(200);
      const notes = server.db.select().from(notification).all();
      expect(notes.length).toBeGreaterThanOrEqual(1);
      for (const n of notes) {
        seenTypes.push(n.type);
        expect(n.entityId).toBe(todoId);
        expect(n.entityRef.title).toBe('Fix payment webhook race');
        expect(n.entityRef.seqNum).toBe(42);
        expect(n.entityRef.projectId).toBe(projId);
        expect(n.entityRef.title).not.toContain('OAR worker session');
      }
    }
    expect(seenTypes).toContain('build_review');
    expect(seenTypes).toContain('quota_wait');
  });

  test('watched worker completion suppresses raw todo_done notification while unwatched worker emits it', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(server, { name: 'm2' });
    const projId = 'proj-2b-2';
    server.db
      .insert(project)
      .values({
        id: projId,
        name: 'Proj 2B-2',
        teamId: server.team.id,
        localPath: '/tmp/proj-2b-2',
      })
      .run();

    const store = new OarStreamStore({ db: server.db, streamsDir: `${server.homeDir}/streams` });
    const cDeps = chiefDepsOf(server);
    const chiefRow = ensureChief(cDeps, server.team.id);
    const threadId = 'thread-2b-watch';
    insertThread(server, chiefRow.id, threadId);

    // 1. Coordinator-watched worker completes -> 0 notifications, 1 coordinator_input wake
    const watchedSess = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const watchedTodoId = 'todo-2b-watched';
    server.db
      .insert(todo)
      .values({
        id: watchedTodoId,
        teamId: server.team.id,
        projectId: projId,
        title: 'Watched task',
        phase: 'building',
        phaseAt: Date.now(),
        seqNum: 7,
        latestBuildId: watchedSess.id,
      })
      .run();
    addChiefWatch(cDeps, {
      teamId: server.team.id,
      todo: server.db.select().from(todo).where(eq(todo.id, watchedTodoId)).get() as never,
      projectName: 'Proj 2B-2',
      threadId,
    });

    const mToken = machineToken(server, machineId);
    const r1 = await server.app.request(`/api/machine/oar/sessions/${watchedSess.id}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: watchedSess.id, runEpoch: 1, status: 'completed' }),
    });
    expect(r1.status).toBe(200);
    expect(server.db.select().from(notification).all()).toHaveLength(0);
    const inputs = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(inputs).toHaveLength(1);

    // 2. Unwatched worker completes -> emits todo_done with real todo title
    const unwatchedSess = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    const unwatchedTodoId = 'todo-2b-unwatched';
    server.db
      .insert(todo)
      .values({
        id: unwatchedTodoId,
        teamId: server.team.id,
        projectId: projId,
        title: 'Standalone task',
        phase: 'building',
        phaseAt: Date.now(),
        seqNum: 8,
        latestBuildId: unwatchedSess.id,
      })
      .run();
    const r2 = await server.app.request(`/api/machine/oar/sessions/${unwatchedSess.id}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: unwatchedSess.id, runEpoch: 1, status: 'completed' }),
    });
    expect(r2.status).toBe(200);
    const notes = server.db.select().from(notification).all();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.type).toBe('todo_done');
    expect(notes[0]?.entityId).toBe(unwatchedTodoId);
    expect(notes[0]?.entityRef.title).toBe('Standalone task');
    expect(notes[0]?.entityRef.seqNum).toBe(8);
  });
});

describe('2C: scheduler OAR targetIsBusy, real cwd/machineId, and lastRunStatus settlement', () => {
  test('targetIsBusy probes live OAR worker sessions and fireSchedule runs a project without localPath in scratch', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(server, { name: 'm-sched' });
    const store = new OarStreamStore({ db: server.db, streamsDir: `${server.homeDir}/streams` });

    // Project WITHOUT localPath (runs in the runner's scratch folder)
    server.db
      .insert(project)
      .values({ id: 'proj-no-cwd', name: 'No CWD', teamId: server.team.id, localPath: null })
      .run();
    server.db
      .insert(todo)
      .values({
        id: 'todo-no-cwd',
        teamId: server.team.id,
        projectId: 'proj-no-cwd',
        title: 'No CWD Task',
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 1,
        routeOverride: { machineId },
      })
      .run();
    const now = Date.now();
    server.db
      .insert(schedule)
      .values({
        id: 'sched-no-cwd',
        teamId: server.team.id,
        projectId: 'proj-no-cwd',
        todoId: 'todo-no-cwd',
        kind: 'once',
        at: now - 1000,
        tz: 'UTC',
        prompt: 'run check',
        enabled: true,
        nextRunAt: now - 1000,
        createdBy: server.user.id,
      })
      .run();

    const scheduler = createScheduler(
      {
        db: server.db,
        hub: server.hub,
        user: server.user,
        reposDir: `${server.homeDir}/repos`,
        machineHub: {
          isConnected: () => true,
          sendToMachine: () => true,
          expireStarting: () => {},
        } as never,
        oarWorkers: () => ({
          db: server.db,
          machineHub: {
            isConnected: () => true,
            sendToMachine: () => true,
            expireStarting: () => {},
          } as never,
          store,
          teamId: server.team.id,
          secretBox: server.secretBox,
          hub: server.hub,
        }),
      },
      {
        tickMs: 60_000,
        clock: {
          now: () => now,
          setTimer: setTimeout as never,
          clearTimer: clearTimeout as never,
        },
      },
    );

    await scheduler.tick();
    const scratchSched = server.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, 'sched-no-cwd'))
      .get();
    // Placement now falls back to the runner's per-session scratch folder.
    expect(scratchSched?.lastRunStatus).toBe('started');
    expect(scratchSched?.lastRunError).toBeNull();

    // Now test targetIsBusy on a live OAR worker session: missedRunWindow=1 should NOT skip when targetIsBusy is true
    server.db
      .insert(project)
      .values({ id: 'proj-busy', name: 'Busy', teamId: server.team.id, localPath: '/tmp/busy-ws' })
      .run();
    const liveSess = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
    });
    await store.updateSessionStatus({ sessionId: liveSess.id, status: 'active' });
    server.db
      .insert(todo)
      .values({
        id: 'todo-busy',
        teamId: server.team.id,
        projectId: 'proj-busy',
        title: 'Busy Task',
        phase: 'building',
        phaseAt: now,
        seqNum: 2,
        latestBuildId: liveSess.id,
      })
      .run();
    server.db
      .insert(schedule)
      .values({
        id: 'sched-busy',
        teamId: server.team.id,
        projectId: 'proj-busy',
        todoId: 'todo-busy',
        kind: 'cron',
        cron: '* * * * *',
        tz: 'UTC',
        prompt: 'follow up',
        enabled: true,
        missedRunWindowMs: 1,
        nextRunAt: now - 60_000, // well past 1ms missed-run window
        createdBy: server.user.id,
      })
      .run();

    await scheduler.tick();
    const busySched = server.db.select().from(schedule).where(eq(schedule.id, 'sched-busy')).get();
    expect(busySched?.lastRunStatus).toBe('started');
    expect(busySched?.lastRunStepId).toBe(liveSess.id);

    // Settling the OAR session via /status transitions schedule.lastRunStatus -> completed
    const mToken = machineToken(server, machineId);
    const settleRes = await server.app.request(`/api/machine/oar/sessions/${liveSess.id}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: liveSess.id, runEpoch: 1, status: 'completed' }),
    });
    expect(settleRes.status).toBe(200);
    const settledSched = server.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, 'sched-busy'))
      .get();
    expect(settledSched?.lastRunStatus).toBe('completed');
    expect(settledSched?.lastRunError).toBeNull();

    // Consecutive OAR worker failures increment consecutiveFailures, apply exponential backoff, and circuit-break at 3
    // The owner is reading this task, so presence routing resolves every schedule notice as read.
    // The pause notice must survive instead of being overwritten by a blank todo_failed.
    expect(
      recordClientPresence(server.db, {
        userId: server.user.id,
        teamId: server.team.id,
        clientId: 'owner-desktop',
        kind: 'desktop',
        focused: true,
        activeThreadId: 'todo-busy',
        screenLocked: false,
        systemIdleSec: 0,
        canNotify: true,
        seq: 1,
        automation: false,
      }),
    ).toMatchObject({ accepted: true });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const failSess = await store.createSession({
        teamId: server.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
      });
      await store.updateSessionStatus({ sessionId: failSess.id, status: 'active' });
      server.db
        .update(todo)
        .set({ latestBuildId: failSess.id })
        .where(eq(todo.id, 'todo-busy'))
        .run();
      server.db
        .update(schedule)
        .set({ lastRunStatus: 'started', lastRunStepId: failSess.id })
        .where(eq(schedule.id, 'sched-busy'))
        .run();
      const failRes = await server.app.request(`/api/machine/oar/sessions/${failSess.id}/status`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sessionId: failSess.id, runEpoch: 1, status: 'failed' }),
      });
      expect(failRes.status).toBe(200);
      const afterFail = server.db
        .select()
        .from(schedule)
        .where(eq(schedule.id, 'sched-busy'))
        .get();
      expect(afterFail?.consecutiveFailures).toBe(attempt);
      if (attempt < 3) {
        expect(afterFail?.enabled).toBe(true);
        expect(afterFail?.retryNotBefore).toBeGreaterThan(Date.now());
      } else {
        expect(afterFail?.enabled).toBe(false);
        expect(afterFail?.pausedReason).toBe('retry_cap');
        expect(afterFail?.retryNotBefore).toBeNull();
      }
    }

    const pauseNotices = server.db
      .select()
      .from(notification)
      .all()
      .filter((row) => JSON.stringify(row).includes('paused after 3 consecutive failures'));
    expect(pauseNotices).toHaveLength(1);
    expect(pauseNotices[0]?.type).toBe('schedule_run');
    expect(pauseNotices[0]?.notice?.parts[0]?.reason).toBe('schedule_failed_paused');
    expect(
      server.db
        .select()
        .from(notification)
        .all()
        .filter((row) => row.type === 'todo_failed'),
    ).toHaveLength(0);
  });

  test('a schedule with a routeOverride machine dispatches its worker to that machine', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const targetMachineId = insertMachine(server, { name: 'm-target' });
    insertMachine(server, { name: 'm-other' });
    const store = new OarStreamStore({ db: server.db, streamsDir: `${server.homeDir}/streams` });

    server.db
      .insert(project)
      .values({
        id: 'proj-route',
        name: 'Route',
        teamId: server.team.id,
        localPath: '/tmp/route-ws',
      })
      .run();
    server.db
      .insert(todo)
      .values({
        id: 'todo-route',
        teamId: server.team.id,
        projectId: 'proj-route',
        title: 'Route Task',
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 3,
        routeOverride: { machineId: targetMachineId },
      })
      .run();
    const now = Date.now();
    server.db
      .insert(schedule)
      .values({
        id: 'sched-route',
        teamId: server.team.id,
        projectId: 'proj-route',
        todoId: 'todo-route',
        kind: 'once',
        at: now - 1000,
        tz: 'UTC',
        prompt: 'run check',
        enabled: true,
        nextRunAt: now - 1000,
        createdBy: server.user.id,
      })
      .run();

    const sentTo: string[] = [];
    const machineHub = {
      isConnected: () => true,
      sendToMachine: (machineId: string) => {
        sentTo.push(machineId);
        return true;
      },
      expireStarting: () => {},
    } as never;
    const scheduler = createScheduler(
      {
        db: server.db,
        hub: server.hub,
        user: server.user,
        reposDir: `${server.homeDir}/repos`,
        machineHub,
        oarWorkers: () => ({
          db: server.db,
          machineHub,
          store,
          teamId: server.team.id,
          secretBox: server.secretBox,
          hub: server.hub,
        }),
      },
      {
        tickMs: 60_000,
        clock: {
          now: () => now,
          setTimer: setTimeout as never,
          clearTimer: clearTimeout as never,
        },
      },
    );

    await scheduler.tick();
    scheduler.stop();

    const dispatched = server.db
      .select()
      .from(schedule)
      .where(eq(schedule.id, 'sched-route'))
      .get();
    expect(dispatched?.lastRunStatus).toBe('started');
    expect(dispatched?.lastRunStepId).not.toBeNull();
    const worker = server.db
      .select()
      .from(session)
      .where(eq(session.id, dispatched?.lastRunStepId as string))
      .get();
    expect(worker?.machineId).toBe(targetMachineId);
    expect(sentTo).toContain(targetMachineId);
  });
});

describe('2A: coalesced parallel worker completion wakes & 5 edge guards', () => {
  function setupThread(server: TestServer, threadId: string) {
    const chiefRow = ensureChief(chiefDepsOf(server), server.team.id);
    insertThread(server, chiefRow.id, threadId);
    server.db
      .insert(project)
      .values({ id: `proj-${threadId}`, name: 'P', teamId: server.team.id, localPath: '/tmp/p' })
      .run();
    return chiefRow;
  }

  test('folds unclaimed wakes, avoids duplicate wakeDirectNote, and orders failed first', () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-fold';
    setupThread(server, threadId);
    server.db
      .insert(chiefMessage)
      .values({
        id: 'user-msg-note',
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: 'thread-message',
          todoId: 'todo-a',
          seqNum: 1,
          title: 'Task A',
          excerpt: 'Ping while workers run',
          delivered: 'steer',
          conversationId: 'conv-a',
          by: 'user',
        }),
        origin: 'user',
        createdAt: Date.now(),
      })
      .run();

    const first = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-a',
      sessionId: 'sess-a',
      status: 'completed',
      body: 'Task A completed cleanly.',
    });
    expect(first.folded).toBe(false);

    const second = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-b',
      sessionId: 'sess-b',
      status: 'failed',
      body: 'Task B failed with exit 1.',
    });
    expect(second.folded).toBe(true);
    expect(second.stepId).toBe(first.stepId);

    const rows = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(rows).toHaveLength(1);
    const content = rows[0]?.content ?? '';
    expect(content.startsWith('[wake:failed] provenance=watch:todo-b')).toBe(true);
    expect(content.indexOf('Task B failed')).toBeLessThan(content.indexOf('Task A completed'));
    expect(content.match(/【你上一轮之后/g)?.length ?? 0).toBe(1);
  });

  test('optimistic claim guard falls back to INSERT when pending row was just claimed', () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-claim';
    setupThread(server, threadId);

    const first = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-c1',
      sessionId: 'sess-c1',
      status: 'completed',
      body: 'Done 1',
    });
    server.db
      .update(coordinatorInput)
      .set({ state: 'consumed', conversationId: 'conv-1', entryId: 'entry-1' })
      .where(eq(coordinatorInput.id, first.stepId))
      .run();

    const second = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-c2',
      sessionId: 'sess-c2',
      status: 'completed',
      body: 'Done 2',
    });
    expect(second.folded).toBe(false);
    expect(second.stepId).not.toBe(first.stepId);
    const rows = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(rows).toHaveLength(2);
  });

  test('does not fold across incompatible IM origins or scheduled wakes', () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-im';
    setupThread(server, threadId);

    server.db
      .insert(coordinatorInput)
      .values({
        id: 'sched-inp-1',
        threadId,
        stepId: 'sched-step-1',
        kind: 'initial',
        ownerMessageIds: [],
        content: '[wake:settle] provenance=watch:sched-todo\nScheduled',
        state: 'pending',
        conversationId: null,
        createdAt: Date.now(),
      })
      .run();
    server.db
      .insert(schedule)
      .values({
        id: 'sched-guard-1',
        teamId: server.team.id,
        todoId: 'sched-todo',
        kind: 'once',
        at: Date.now(),
        tz: 'UTC',
        lastRunStepId: 'sched-step-1',
        createdBy: server.user.id,
      })
      .run();

    const res1 = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-im-1',
      sessionId: 'sess-im-1',
      status: 'completed',
      body: 'IM wake 1',
    });
    expect(res1.folded).toBe(false);

    server.db
      .insert(imConnection)
      .values({
        id: 'im-conn-1',
        teamId: server.team.id,
        userId: server.user.id,
        platform: 'slack',
        secretCipher: 'enc',
        pairedSenders: [],
        status: 'ready',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    server.db
      .insert(imTurnOrigin)
      .values({
        stepId: res1.stepId,
        threadId,
        connId: 'im-conn-1',
        chatKey: 'chat-A',
        senderId: 'sender-A',
        createdAt: Date.now(),
      })
      .run();

    const res2 = enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
      todoId: 'todo-im-2',
      sessionId: 'sess-im-2',
      status: 'completed',
      body: 'Non-IM wake 2',
    });
    expect(res2.folded).toBe(false);
    expect(res2.stepId).not.toBe(res1.stepId);
  });

  test('enforces 24k combined char cap while preserving every inspect_task pointer', () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-cap';
    setupThread(server, threadId);

    for (let i = 1; i <= 4; i += 1) {
      const longBody = `${'A'.repeat(10_000)}\ninspect_task sessionId=sess-cap-${i}`;
      enqueueCoalescedWorkerWake(chiefDepsOf(server), threadId, {
        todoId: `todo-cap-${i}`,
        sessionId: `sess-cap-${i}`,
        status: 'completed',
        body: longBody,
      });
    }
    const rows = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(rows).toHaveLength(1);
    const content = rows[0]?.content ?? '';
    expect(content.length).toBeLessThanOrEqual(OAR_COALESCED_WAKE_MAX_CHARS);
    for (let i = 1; i <= 4; i += 1) {
      expect(content).toContain(`inspect_task sessionId=sess-cap-${i}`);
    }
  });

  test('sibling-active coalesce window holds wake briefly and flushes immediately when last sibling finishes', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-window';
    const chiefRow = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    const siblingTodo = {
      id: 'todo-sib-2',
      teamId: server.team.id,
      projectId: `proj-${threadId}`,
      title: 'Sibling 2',
      phase: 'building' as const,
      phaseAt: Date.now(),
      seqNum: 2,
      latestBuildId: 'sess-sib-2',
    };
    server.db.insert(todo).values(siblingTodo).run();
    addChiefWatch(chiefDepsOf(server), {
      teamId: server.team.id,
      todo: server.db.select().from(todo).where(eq(todo.id, 'todo-sib-2')).get() as never,
      projectName: 'P',
      threadId,
    });

    const w1 = enqueueCoalescedWorkerWake(
      { ...chiefDepsOf(server), wakeCoalesceMs: 80 },
      threadId,
      {
        todoId: 'todo-sib-1',
        sessionId: 'sess-sib-1',
        status: 'completed',
        body: 'Sibling 1 done',
      },
    );
    expect(w1.deferredMs).toBe(80);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    server.db.update(chief).set({ watches: [] }).where(eq(chief.id, chiefRow.id)).run();
    const w2 = enqueueCoalescedWorkerWake(
      { ...chiefDepsOf(server), wakeCoalesceMs: 80 },
      threadId,
      {
        todoId: 'todo-sib-2',
        sessionId: 'sess-sib-2',
        status: 'completed',
        body: 'Sibling 2 done',
      },
    );
    expect(w2.folded).toBe(true);
    expect(w2.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, 120));
    expect(wakeSpy).toHaveBeenCalledTimes(1);
  });

  test('3+ concurrent watched siblings hold coalesce window across middle completions and wake once', () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const threadId = 'thread-2a-three-siblings';
    const chiefRow = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    for (const idx of [2, 3]) {
      server.db
        .insert(todo)
        .values({
          id: `todo-3sib-${idx}`,
          teamId: server.team.id,
          projectId: `proj-${threadId}`,
          title: `Sibling ${idx}`,
          phase: 'building',
          phaseAt: Date.now(),
          seqNum: idx,
          latestBuildId: `sess-3sib-${idx}`,
        })
        .run();
      addChiefWatch(chiefDepsOf(server), {
        teamId: server.team.id,
        todo: server.db
          .select()
          .from(todo)
          .where(eq(todo.id, `todo-3sib-${idx}`))
          .get() as never,
        projectName: 'P',
        threadId,
      });
    }

    const w1 = enqueueCoalescedWorkerWake(
      { ...chiefDepsOf(server), wakeCoalesceMs: 250 },
      threadId,
      {
        todoId: 'todo-3sib-1',
        sessionId: 'sess-3sib-1',
        status: 'completed',
        body: 'Sibling 1 done',
      },
    );
    expect(w1.deferredMs).toBe(250);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    // Sibling 2 finishes while Sibling 3 is STILL active: must fold AND keep waiting!
    const remainingWatches = (
      server.db.select().from(chief).where(eq(chief.id, chiefRow.id)).get()?.watches ?? []
    ).filter((w) => w.todoId !== 'todo-3sib-2');
    server.db
      .update(chief)
      .set({ watches: remainingWatches })
      .where(eq(chief.id, chiefRow.id))
      .run();

    const w2 = enqueueCoalescedWorkerWake(
      { ...chiefDepsOf(server), wakeCoalesceMs: 250 },
      threadId,
      {
        todoId: 'todo-3sib-2',
        sessionId: 'sess-3sib-2',
        status: 'completed',
        body: 'Sibling 2 done',
      },
    );
    expect(w2.folded).toBe(true);
    expect(w2.deferredMs).toBe(250);
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    // Sibling 3 (last active sibling) finishes: must fold AND flush immediately once!
    server.db.update(chief).set({ watches: [] }).where(eq(chief.id, chiefRow.id)).run();
    const w3 = enqueueCoalescedWorkerWake(
      { ...chiefDepsOf(server), wakeCoalesceMs: 250 },
      threadId,
      {
        todoId: 'todo-3sib-3',
        sessionId: 'sess-3sib-3',
        status: 'completed',
        body: 'Sibling 3 done',
      },
    );
    expect(w3.folded).toBe(true);
    expect(w3.deferredMs).toBe(0);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
  });

  async function seedFanOut(
    server: TestServer,
    chiefId: string,
    projectId: string,
    machineId: string,
    threadIds: readonly string[],
    titles: readonly string[],
  ): Promise<{ todoId: string; sessionId: string; title: string }[]> {
    const store = new OarStreamStore({ db: server.db, streamsDir: `${server.homeDir}/streams` });
    const now = Date.now();
    const seeded: { todoId: string; sessionId: string; title: string }[] = [];
    for (const [index, title] of titles.entries()) {
      const sess = await store.createSession({
        teamId: server.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
      });
      const todoId = `todo-fan-${index + 1}`;
      server.db
        .insert(todo)
        .values({
          id: todoId,
          teamId: server.team.id,
          projectId,
          title,
          phase: 'building',
          phaseAt: now,
          seqNum: index + 1,
          latestBuildId: sess.id,
        })
        .run();
      seeded.push({ todoId, sessionId: sess.id, title });
    }
    server.db
      .update(chief)
      .set({
        watches: seeded.flatMap((entry, index) =>
          threadIds.map((threadId) => ({
            todoId: entry.todoId,
            projectId,
            seqNum: index + 1,
            title: entry.title,
            projectName: 'P',
            phase: 'building' as const,
            reason: 'Dispatched by the chief: report back when it parks at a gate or settles.',
            createdAt: now,
            threadId,
            threadTitle: 'Coordinator',
          })),
        ),
      })
      .where(eq(chief.id, chiefId))
      .run();
    return seeded;
  }

  async function postWorkerStatus(
    server: TestServer,
    mToken: string,
    sessionId: string,
    status: 'completed' | 'failed',
  ): Promise<void> {
    const res = await server.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId, runEpoch: 1, status }),
    });
    expect(res.status).toBe(200);
  }

  test('two watching threads each coalesce three sibling completions into one pending input', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(server, { name: 'm-fan' });
    const projId = 'proj-2a-fan';
    server.db
      .insert(project)
      .values({ id: projId, name: 'Fan Out', teamId: server.team.id, localPath: '/tmp/fan' })
      .run();
    const chiefRow = ensureChief(chiefDepsOf(server), server.team.id);
    const globalThread = 'thread-2a-fan-global';
    const channelThread = 'thread-2a-fan-channel';
    insertThread(server, chiefRow.id, globalThread);
    insertThread(server, chiefRow.id, channelThread, projId);

    const seeded = await seedFanOut(
      server,
      chiefRow.id,
      projId,
      machineId,
      [globalThread, channelThread],
      ['Worker 1', 'Worker 2', 'Worker 3'],
    );
    const mToken = machineToken(server, machineId);

    // All three complete well within the 1.5s sibling coalesce window.
    for (const entry of seeded)
      await postWorkerStatus(server, mToken, entry.sessionId, 'completed');

    for (const threadId of [globalThread, channelThread]) {
      const pending = server.db
        .select()
        .from(coordinatorInput)
        .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
        .all();
      expect(pending, threadId).toHaveLength(1);
    }
  });

  test('completed, completed and failed within the window fold into one input with the failed worker first', async () => {
    const server = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(server, { name: 'm-fan-order' });
    const projId = 'proj-2a-fan-order';
    server.db
      .insert(project)
      .values({ id: projId, name: 'Fan Out Order', teamId: server.team.id, localPath: '/tmp/fan' })
      .run();
    const chiefRow = ensureChief(chiefDepsOf(server), server.team.id);
    const globalThread = 'thread-2a-order-global';
    const channelThread = 'thread-2a-order-channel';
    insertThread(server, chiefRow.id, globalThread);
    insertThread(server, chiefRow.id, channelThread, projId);

    const seeded = await seedFanOut(
      server,
      chiefRow.id,
      projId,
      machineId,
      [globalThread, channelThread],
      ['Worker A', 'Worker B', 'Worker C'],
    );
    const mToken = machineToken(server, machineId);
    const [first, second, third] = seeded;

    await postWorkerStatus(server, mToken, first!.sessionId, 'completed');
    await postWorkerStatus(server, mToken, second!.sessionId, 'completed');
    await postWorkerStatus(server, mToken, third!.sessionId, 'failed');

    const pending = server.db
      .select()
      .from(coordinatorInput)
      .where(
        and(eq(coordinatorInput.threadId, channelThread), eq(coordinatorInput.state, 'pending')),
      )
      .all();
    expect(pending).toHaveLength(1);
    const content = renderWakeState(server.db, pending[0]?.content ?? '');
    expect(content.startsWith(`[wake:failed] provenance=watch:${third!.todoId}`)).toBe(true);
    expect(content.indexOf('运行失败')).toBeLessThan(content.indexOf('已完成（done）'));
    expect(server.db.select().from(notification).all()).toHaveLength(0);
  });
});
