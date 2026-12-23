import {
  BUILD_FAILURE_ROW_KIND,
  machineStreamEventSchema,
  type OarSessionStatus,
  type ProjectRepoKind,
  systemRowOf,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  designVersion,
  machine as machineTable,
  message as messageTable,
  notification as notificationTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { sweepOfflineRunners } from '../src/services/machines/runner-offline.js';
import { expireStalledStops } from '../src/services/oar/oar-stop-timeout.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  releaseParkedSteps,
  setQuotaResume,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { restartFailedBuild } from '../src/services/tasks/build-restart.js';
import { sendBuildSteer } from '../src/services/tasks/build-steer.js';
import { applyBuildStepAction } from '../src/services/tasks/build-step-action.js';
import {
  cancelBuild,
  requestBackgroundTaskStop,
  requestStop,
  stopActiveStepsForArchive,
  stopOarWorker,
} from '../src/services/tasks/build-stop.js';
import { sendOarWorkerControl } from '../src/services/tasks/queued-send.js';
import { automaticRetryOwed } from '../src/services/tasks/retry-policy.js';
import { queueTaskMessage } from '../src/services/tasks/task-message-queue.js';
import { getTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

function insertOarTask(
  s: TestServer,
  input: {
    buildId: string;
    phase:
      | 'todo'
      | 'queued'
      | 'planning'
      | 'confirm'
      | 'building'
      | 'needs_input'
      | 'done'
      | 'failed'
      | 'stopped'
      | 'closed';
    sessionStatus: OarSessionStatus;
    machineId?: string;
    withBuild?: boolean;
    withSession?: boolean;
    spec?: string;
    repoKind?: ProjectRepoKind;
    localPath?: string | null;
  },
) {
  const now = nowMs();
  const machineId = input.machineId ?? insertMachine(s, { name: `runner-${input.buildId}` });
  const projectId = `project-${input.buildId}`;
  const todoId = `todo-${input.buildId}`;
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      name: projectId,
      teamId: s.team.id,
      repoKind: input.repoKind ?? 'local',
      ...(input.repoKind === 'github' ? { githubRepo: 'acme/restart-repo' } : {}),
      localPath: input.localPath === undefined ? '/tmp/project' : input.localPath,
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: `task ${input.buildId}`,
      spec: input.spec ?? 'Implement the requested change',
      phase: input.phase,
      phaseAt: now,
      seqNum: 1,
      latestBuildId: input.buildId,
    })
    .run();
  if (input.withBuild !== false) {
    s.db
      .insert(buildTable)
      .values({
        id: input.buildId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        createdAt: now,
      })
      .run();
  }
  if (input.withSession !== false) {
    s.db
      .insert(sessionTable)
      .values({
        id: input.buildId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: input.sessionStatus,
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  const events: unknown[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  return { machineId, projectId, todoId, events, release };
}

function sessionRow(s: TestServer, id: string) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.id, id)).get();
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

async function postRunnerStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  status: OarSessionStatus,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, runEpoch: 1, status }),
  });
}

function seedCoordinatorThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = nowMs();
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

describe('OAR stop, restart, queue, steer, and retry reconnection', () => {
  test('requestStop marks the worker stopping, then the runner ack disposes it and settles the task', async () => {
    const s = bootServer();
    const buildId = 'build-stop-active';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const token = machineToken(s, task.machineId);
    try {
      const result = requestStop(
        s.svc,
        buildId,
        { discard: true },
        { actor: 'person', reason: 'stop this task' },
      );

      expect(result).toEqual({ delegated: false });
      expect(task.events).toEqual([
        {
          type: 'oar.worker.abort',
          sessionId: buildId,
          runEpoch: 1,
          reason: 'stop this task',
        },
      ]);
      expect(machineStreamEventSchema.parse(task.events[0])).toEqual(task.events[0]);
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'stopping',
        closedAt: null,
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
      expect(s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()).toMatchObject({
        errorMessage: expect.any(String),
        stop: expect.objectContaining({ actor: 'person', reason: 'stop this task' }),
      });

      const ack = await postRunnerStatus(s, token, buildId, 'disposed');
      expect(ack.status).toBe(200);
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'disposed',
        closedAt: expect.any(Number),
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('stopOarWorker waits for the runner ack and settles a Coordinator stop without a failure wake', async () => {
    const s = bootServer();
    const buildId = 'build-stop-coordinator-ack';
    seedCoordinatorThread(s, 'chief-thread-stop-coordinator-ack');
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const token = machineToken(s, task.machineId);
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      const result = stopOarWorker(s.svc, row, 'Stopped by Coordinator');

      expect(result).toEqual({ delivered: true, status: 'stopping' });
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'stopping', closedAt: null });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'building' });

      const ack = await postRunnerStatus(s, token, buildId, 'failed');
      expect(ack.status).toBe(200);
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'disposed',
        closedAt: expect.any(Number),
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
      expect(s.db.select().from(coordinatorInput).all()).toEqual([]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('a non-terminal runner report while stopping leaves the session stopping', async () => {
    const s = bootServer();
    const buildId = 'build-stop-active-report';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const token = machineToken(s, task.machineId);
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop')).toEqual({ delivered: true, status: 'stopping' });

      const report = await postRunnerStatus(s, token, buildId, 'active');
      expect(report.status).toBe(200);
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'stopping', closedAt: null });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('expireStalledStops moves only ack timeouts to needs_attention', () => {
    const s = bootServer();
    const buildId = 'build-stop-timeout';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop')).toEqual({ delivered: true, status: 'stopping' });
      const stopping = sessionRow(s, buildId);
      if (stopping === undefined) throw new Error('missing stopping session');

      expireStalledStops(s.db, { now: stopping.updatedAt + 29_999, timeoutMs: 30_000 });
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'stopping', closedAt: null });

      expireStalledStops(s.db, { now: stopping.updatedAt + 30_000, timeoutMs: 30_000 });
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'needs_attention', closedAt: null });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'building' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('stopOarWorker stores needs_attention immediately when the runner cannot receive the abort', () => {
    const s = bootServer();
    const buildId = 'build-stop-offline-runner';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    task.release();
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      const result = stopOarWorker(s.svc, row, 'stop');

      expect(result).toEqual({ delivered: false, status: 'needs_attention' });
      expect(task.events).toEqual([]);
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'needs_attention', closedAt: null });
    } finally {
      s.dispose();
    }
  });

  test('stopOarWorker is a no-op on completed and already stopping sessions', () => {
    const s = bootServer();
    const completedId = 'build-stop-completed-noop';
    const completedTask = insertOarTask(s, {
      buildId: completedId,
      phase: 'done',
      sessionStatus: 'completed',
    });
    const stoppingId = 'build-stop-twice';
    const stoppingTask = insertOarTask(s, {
      buildId: stoppingId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const completed = sessionRow(s, completedId);
      if (completed === undefined) throw new Error('missing completed fixture');
      expect(stopOarWorker(s.svc, completed, 'stop')).toEqual({
        delivered: false,
        status: 'completed',
      });
      expect(completedTask.events).toEqual([]);

      const stopping = sessionRow(s, stoppingId);
      if (stopping === undefined) throw new Error('missing stopping fixture');
      expect(stopOarWorker(s.svc, stopping, 'stop')).toEqual({
        delivered: true,
        status: 'stopping',
      });
      const stored = sessionRow(s, stoppingId);
      if (stored === undefined) throw new Error('missing stored stopping session');
      const eventCount = stoppingTask.events.length;
      expect(stopOarWorker(s.svc, stored, 'stop again')).toEqual({
        delivered: false,
        status: 'stopping',
      });
      expect(stoppingTask.events).toHaveLength(eventCount);
      expect(sessionRow(s, stoppingId)).toMatchObject({
        status: 'stopping',
        updatedAt: stored.updatedAt,
      });
    } finally {
      completedTask.release();
      stoppingTask.release();
      s.dispose();
    }
  });

  test('steer_task rejects a stopping worker instead of resuming it', async () => {
    const s = bootServer();
    const buildId = 'build-stop-steer-rejected';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
      withBuild: false,
    });
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop')).toEqual({ delivered: true, status: 'stopping' });
      const tools = buildCoordinatorMcpTools({
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        machineHub: s.machineHub,
        teamId: s.team.id,
        sessionId: 'coordinator-stop-test',
        attachmentsDir: s.attachmentsDir,
        secretBox: s.ctx.secretBox,
      });
      const steer = tools.find((tool) => tool.name === 'steer_task');
      if (steer === undefined) throw new Error('missing steer_task tool');

      await expect(steer.invoke({ sessionId: buildId, text: 'continue' })).rejects.toMatchObject({
        status: 409,
        message: 'Worker is stopping',
      });
      await expect(sendBuildSteer(s.svc, buildId, { content: 'continue' })).rejects.toMatchObject({
        status: 409,
        message: 'Worker is stopping',
      });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('background task stop sends a schema-valid stopTask frame carrying taskId', () => {
    const s = bootServer();
    const buildId = 'build-stop-background-task';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      requestBackgroundTaskStop(s.svc, buildId, 'task-1');

      expect(task.events).toEqual([
        {
          type: 'oar.worker.stopTask',
          sessionId: buildId,
          runEpoch: 1,
          taskId: 'task-1',
        },
      ]);
      expect(machineStreamEventSchema.parse(task.events[0])).toEqual(task.events[0]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('stopTask control rejects a missing taskId as a client error before sending', () => {
    const s = bootServer();
    const buildId = 'build-stop-task-missing-id';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      let thrown: unknown;
      try {
        sendOarWorkerControl(s.svc, row, 'stopTask');
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({ status: 400 });
      expect(task.events).toEqual([]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('archive disposes a warm-idle OAR worker session instead of ignoring it', () => {
    const s = bootServer();
    const buildId = 'build-archive-warm';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'warm_idle',
    });
    try {
      stopActiveStepsForArchive(s.svc, task.todoId, {
        actor: 'person',
        reason: 'archive this task',
      });

      expect(task.events).toEqual([
        {
          type: 'oar.worker.dispose',
          sessionId: buildId,
          runEpoch: 1,
          reason: 'archive this task',
        },
      ]);
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'disposed',
        closedAt: expect.any(Number),
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('restart dispatches a fresh OAR worker session when no legacy step exists', async () => {
    const s = bootServer();
    const oldBuildId = 'build-restart-old';
    const task = insertOarTask(s, {
      buildId: oldBuildId,
      phase: 'failed',
      sessionStatus: 'failed',
      spec: 'Fix the flaky integration test',
    });
    s.db
      .update(buildTable)
      .set({ errorMessage: 'temporary runner failure', retryAttempt: 0 })
      .where(eq(buildTable.id, oldBuildId))
      .run();
    try {
      const oldRow = s.db.select().from(buildTable).where(eq(buildTable.id, oldBuildId)).get();
      const todoRecord = getTodo(s.svc, task.todoId);
      expect(oldRow).toBeDefined();
      expect(todoRecord).not.toBeNull();
      if (oldRow === undefined || todoRecord === null) throw new Error('missing restart fixture');

      await restartFailedBuild(
        s.svc,
        oldRow,
        todoRecord,
        {
          feedback: 'Use the fixed runner image this time',
          clientMessageId: 'restart-client-1',
        },
        'Owner',
        'person',
        undefined,
      );

      const restarted = getTodo(s.svc, task.todoId);
      expect(restarted).toMatchObject({ phase: 'queued' });
      expect(restarted?.latestBuildId).not.toBe(oldBuildId);
      expect(restarted?.latestBuildId).toEqual(expect.any(String));
      const newBuildId = restarted?.latestBuildId ?? '';
      expect(sessionRow(s, newBuildId)).toMatchObject({
        status: 'opening',
        machineId: task.machineId,
        kind: 'worker',
      });
      expect(task.events).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: newBuildId,
          runtime: 'antigravity',
          workspace: {
            repoKind: 'local',
            projectId: task.projectId,
            localPath: '/tmp/project',
            baseBranch: null,
            branch: `cairn/task-${newBuildId}`,
          },
          runEpoch: 1,
        }),
      ]);
      expect('cwd' in (task.events[0] as Record<string, unknown>)).toBe(false);
      const prompt = (task.events[0] as { prompt?: unknown }).prompt;
      expect(String(prompt)).toContain('Fix the flaky integration test');
      expect(String(prompt)).toContain('Use the fixed runner image this time');
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('restart of a github project without localPath uses runner scratch and records dispatch metadata', async () => {
    const s = bootServer();
    const oldBuildId = 'build-restart-github-no-local-path';
    const task = insertOarTask(s, {
      buildId: oldBuildId,
      phase: 'failed',
      sessionStatus: 'failed',
      spec: 'Fix the github project',
      repoKind: 'github',
      localPath: null,
    });
    s.db
      .update(buildTable)
      .set({ errorMessage: 'temporary runner failure', retryAttempt: 0 })
      .where(eq(buildTable.id, oldBuildId))
      .run();
    try {
      const oldRow = s.db.select().from(buildTable).where(eq(buildTable.id, oldBuildId)).get();
      const todoRecord = getTodo(s.svc, task.todoId);
      if (oldRow === undefined || todoRecord === null) throw new Error('missing restart fixture');

      await restartFailedBuild(
        s.svc,
        oldRow,
        todoRecord,
        { feedback: 'Retry the release repair', clientMessageId: 'restart-github-cwd-1' },
        'Owner',
        'person',
        undefined,
      );

      const newBuildId = getTodo(s.svc, task.todoId)?.latestBuildId ?? '';
      expect(newBuildId).not.toBe(oldBuildId);
      const event = task.events.find(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' &&
          item !== null &&
          (item as { type?: unknown }).type === 'oar.worker',
      );
      expect(event?.sessionId).toBe(newBuildId);
      expect('cwd' in (event ?? {})).toBe(false);
      expect(event?.workspace).toMatchObject({ repoKind: 'github' });
      const metadata = oarStreamStoreOf(s.ctx).readSessionMetadata(newBuildId);
      expect(metadata).not.toBeNull();
      expect(metadata?.projectId).toBe(task.projectId);
      expect('cwd' in (metadata ?? {})).toBe(false);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('sendBuildSteer relays a live OAR input and records the user transcript row', async () => {
    const s = bootServer();
    const buildId = 'build-steer-live';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const result = await sendBuildSteer(
        s.svc,
        buildId,
        { content: 'Also check the migration rollback', clientMessageId: 'steer-client-1' },
        { human: true },
      );

      expect(result).toMatchObject({ conversationId: buildId, delivered: 'steer' });
      expect(task.events).toEqual([
        {
          type: 'oar.worker.input',
          sessionId: buildId,
          runEpoch: 1,
          text: 'Also check the migration rollback',
          clientMessageId: 'steer-client-1',
        },
      ]);
      expect(
        s.db.select().from(messageTable).where(eq(messageTable.conversationId, buildId)).all(),
      ).toEqual([
        expect.objectContaining({
          role: 'user',
          content: 'Also check the migration rollback',
          clientMessageId: 'steer-client-1',
        }),
      ]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test.each(['waiting_question', 'waiting_approval', 'needs_attention'] as const)(
    'sendBuildSteer relays in place while the runner holds a live %s turn',
    async (sessionStatus) => {
      const s = bootServer();
      const buildId = `build-steer-${sessionStatus}`;
      const task = insertOarTask(s, {
        buildId,
        phase: 'building',
        sessionStatus,
      });
      try {
        const result = await sendBuildSteer(
          s.svc,
          buildId,
          { content: `Steer the ${sessionStatus} turn`, clientMessageId: `steer-${sessionStatus}` },
          { human: true },
        );

        expect(result).toMatchObject({ conversationId: buildId, delivered: 'steer' });
        expect(task.events).toEqual([
          {
            type: 'oar.worker.input',
            sessionId: buildId,
            runEpoch: 1,
            text: `Steer the ${sessionStatus} turn`,
            clientMessageId: `steer-${sessionStatus}`,
          },
        ]);
        expect(
          s.db.select().from(todoTable).where(eq(todoTable.id, task.todoId)).get()?.phase,
        ).toBe('building');
      } finally {
        task.release();
        s.dispose();
      }
    },
  );

  test('queueTaskMessage enqueues through the live OAR input relay instead of a retired queue stub', async () => {
    const s = bootServer();
    const buildId = 'build-queue-live';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const result = await queueTaskMessage(
        { ...s.svc, steerOptions: { human: true } },
        buildId,
        'Queue this follow-up for the worker',
        false,
        'queue-client-1',
      );

      expect(result).toMatchObject({ conversationId: buildId, delivered: 'steer' });
      expect(task.events).toEqual([
        expect.objectContaining({
          type: 'oar.worker.input',
          sessionId: buildId,
          text: 'Queue this follow-up for the worker',
          clientMessageId: 'queue-client-1',
        }),
      ]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test.each([
    ['a Coordinator-dispatched task', false],
    ['a task with a build row', true],
  ] as const)(
    'a follow-up to %s the owner stopped resumes its OAR worker session',
    async (_label, withBuild) => {
      const s = bootServer();
      const buildId = `build-stopped-followup-${withBuild ? 'row' : 'session'}`;
      const task = insertOarTask(s, {
        buildId,
        phase: 'building',
        sessionStatus: 'active',
        withBuild,
      });
      try {
        if (withBuild) {
          s.db
            .update(buildTable)
            .set({
              retryClass: 'transient',
              retryNextAt: nowMs() + 60_000,
              retryParkReason: 'retries_exhausted',
              retryAttempt: 2,
            })
            .where(eq(buildTable.id, buildId))
            .run();
        }
        expect(cancelBuild(s.svc, buildId, { actor: 'person', reason: 'pause here' })).toBe(
          'stopped',
        );
        expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
        expect(sessionRow(s, buildId)).toMatchObject({ status: 'stopping' });
        const stoppingRes = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, {
          content: '继续',
          clientMessageId: 'followup-while-stopping',
        });
        expect(stoppingRes.status).toBe(409);
        const acked = await postRunnerStatus(s, machineToken(s, task.machineId), buildId, 'failed');
        expect(acked.status).toBe(200);
        expect(sessionRow(s, buildId)).toMatchObject({ status: 'disposed' });
        task.events.length = 0;

        const body = { content: '继续', clientMessageId: 'followup-stopped-1' };
        const res = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, body);

        expect({ status: res.status, body: await res.json() }).toEqual({
          status: 201,
          body: { todoId: task.todoId, conversationId: buildId, delivered: 'new-turn' },
        });
        expect(task.events).toEqual([
          expect.objectContaining({
            type: 'oar.worker',
            sessionId: buildId,
            runEpoch: 2,
            prompt: '继续',
            workspace: {
              repoKind: 'local',
              projectId: task.projectId,
              localPath: '/tmp/project',
              baseBranch: null,
              branch: `cairn/task-${buildId}`,
            },
          }),
        ]);
        expect('cwd' in (task.events[0] as Record<string, unknown>)).toBe(false);
        expect(sessionRow(s, buildId)).toMatchObject({ status: 'opening', runEpoch: 2 });
        expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'queued' });
        if (withBuild) {
          const transcript = s.db
            .select()
            .from(messageTable)
            .where(eq(messageTable.conversationId, buildId))
            .all();
          expect(
            transcript.some((row) => {
              const parsed = systemRowOf(row.content);
              return (
                parsed?.kind === BUILD_FAILURE_ROW_KIND &&
                row.role === 'system' &&
                parsed.reason === 'pause here'
              );
            }),
          ).toBe(true);
        }
        // The resumed run is no longer stopped, so the trace must not keep reporting it as stopped.
        expect(s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()).toEqual(
          withBuild
            ? expect.objectContaining({
                errorMessage: null,
                stop: null,
                retryClass: null,
                retryNextAt: null,
                retryParkReason: null,
                retryAttempt: 0,
              })
            : undefined,
        );

        const replay = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, body);
        expect(replay.status).toBe(201);
        expect(await replay.json()).toMatchObject({
          conversationId: buildId,
          delivered: 'new-turn',
        });
        expect(task.events).toHaveLength(1);
      } finally {
        task.release();
        s.dispose();
      }
    },
  );

  test('a stopped build without an OAR session resumes through the fallback with a clean stop marker', async () => {
    const s = bootServer();
    const buildId = 'build-stopped-legacy-followup';
    const task = insertOarTask(s, {
      buildId,
      phase: 'stopped',
      sessionStatus: 'failed',
      withSession: false,
    });
    s.db
      .update(buildTable)
      .set({
        errorMessage: 'legacy failure',
        stop: { actor: 'person', reason: 'pause the legacy build', at: nowMs() },
      })
      .where(eq(buildTable.id, buildId))
      .run();
    try {
      const res = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, {
        content: 'resume the legacy build',
        clientMessageId: 'followup-stopped-legacy-1',
      });

      expect({ status: res.status, body: await res.json() }).toEqual({
        status: 201,
        body: { todoId: task.todoId, conversationId: buildId, delivered: 'new-turn' },
      });
      expect(task.events).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: buildId,
          runEpoch: 1,
          prompt: expect.stringContaining('resume the legacy build'),
        }),
      ]);
      expect(s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get()).toMatchObject({
        errorMessage: null,
        stop: null,
      });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test.each(['confirm', 'stopped'] as const)(
    'a follow-up to a %s task with a warm-idle OAR worker opens a new epoch',
    async (phase) => {
      const s = bootServer();
      const buildId = `build-${phase}-warm-followup`;
      const task = insertOarTask(s, { buildId, phase, sessionStatus: 'warm_idle' });
      try {
        const res = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, {
          content: 'Continue from the warm worker',
          clientMessageId: `followup-${phase}-warm-1`,
        });

        expect({ status: res.status, body: await res.json() }).toEqual({
          status: 201,
          body: { todoId: task.todoId, conversationId: buildId, delivered: 'new-turn' },
        });
        expect(task.events).toEqual([
          expect.objectContaining({
            type: 'oar.worker',
            sessionId: buildId,
            runEpoch: 2,
            prompt: 'Continue from the warm worker',
          }),
        ]);
        expect(sessionRow(s, buildId)).toMatchObject({ status: 'opening', runEpoch: 2 });
      } finally {
        task.release();
        s.dispose();
      }
    },
  );

  test('a warm-idle OAR worker opens a new epoch when the follow-up is explicitly after the turn', async () => {
    const s = bootServer();
    const buildId = 'build-done-warm-after-turn';
    const task = insertOarTask(s, { buildId, phase: 'done', sessionStatus: 'warm_idle' });
    try {
      const result = await sendBuildSteer(
        s.svc,
        buildId,
        { content: 'Start the next turn', clientMessageId: 'followup-done-warm-1' },
        { human: true, afterTurn: true },
      );

      expect(result).toMatchObject({ conversationId: buildId, delivered: 'new-turn' });
      expect(task.events).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: buildId,
          runEpoch: 2,
          prompt: 'Start the next turn',
        }),
      ]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('a retired revision action is rejected instead of falling through to confirm', async () => {
    const s = bootServer();
    const buildId = 'build-retired-revision-guard';
    const task = insertOarTask(s, { buildId, phase: 'confirm', sessionStatus: 'completed' });
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-retired-revision-child',
        teamId: s.team.id,
        projectId: task.projectId,
        title: 'split child',
        spec: 'split child work',
        phase: 'todo',
        phaseAt: nowMs(),
        seqNum: 2,
        sourceTodo: task.todoId,
      })
      .run();
    try {
      await expect(
        applyBuildStepAction(
          s.svc,
          buildId,
          {
            action: 'revision',
            feedback: 'change the approved plan',
            clientMessageId: 'retired-revision-1',
          } as never,
          'Owner',
          'person',
        ),
      ).rejects.toThrow('Unsupported build action');
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'confirm' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('a follow-up to a task waiting at confirm resumes its OAR worker session', async () => {
    const s = bootServer();
    const buildId = 'build-confirm-followup';
    const task = insertOarTask(s, { buildId, phase: 'confirm', sessionStatus: 'completed' });
    try {
      const res = await req(s.app, 'POST', `/api/todos/${task.todoId}/messages`, {
        content: 'Split the migration into its own commit',
        clientMessageId: 'followup-confirm-1',
      });

      expect({ status: res.status, body: await res.json() }).toEqual({
        status: 201,
        body: { todoId: task.todoId, conversationId: buildId, delivered: 'new-turn' },
      });
      expect(task.events).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: buildId,
          runEpoch: 2,
          prompt: 'Split the migration into its own commit',
        }),
      ]);
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'queued' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('automatic retry is not owed while the failed build still has a live OAR session', () => {
    const s = bootServer();
    const buildId = 'build-retry-live';
    insertOarTask(s, {
      buildId,
      phase: 'failed',
      sessionStatus: 'active',
    }).release();
    try {
      const row = s.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get();
      expect(row).toBeDefined();
      if (row === undefined) throw new Error('missing build fixture');
      expect(automaticRetryOwed(s.db, { ...row, errorMessage: 'network timeout' })).toBe(false);

      s.db.update(sessionTable).set({ status: 'failed' }).where(eq(sessionTable.id, buildId)).run();
      expect(automaticRetryOwed(s.db, { ...row, errorMessage: 'network timeout' })).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('F1: sweepOfflineRunners skips needs_attention sessions instead of parking and resurrecting them', () => {
    const s = bootServer();
    const buildId = 'build-offline-needs-attention';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    task.release();
    s.db
      .update(machineTable)
      .set({ online: false })
      .where(eq(machineTable.id, task.machineId))
      .run();
    const reconnectEvents: unknown[] = [];
    let releaseReconnect: (() => void) | undefined;
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop while offline')).toEqual({
        delivered: false,
        status: 'needs_attention',
      });

      const t0 = nowMs();
      sweepOfflineRunners(s.svc, t0);
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'needs_attention' });

      s.db
        .update(machineTable)
        .set({ online: true })
        .where(eq(machineTable.id, task.machineId))
        .run();
      releaseReconnect = s.machineHub.subscribeMachine(s.team.id, task.machineId, (event) => {
        reconnectEvents.push(event);
      });
      sweepOfflineRunners(s.svc, t0 + 1_000);

      expect(sessionRow(s, buildId)).toMatchObject({ status: 'needs_attention' });
      expect(reconnectEvents).toEqual([]);
    } finally {
      releaseReconnect?.();
      s.dispose();
    }
  });

  test('F2: stopOarWorker timer expires its session even if early, survives closed db, and scheduler tick settles stalled stops', async () => {
    vi.useFakeTimers();
    const s = bootServer();
    const buildId = 'build-stop-timer-early';
    const closedDbBuildId = 'build-stop-timer-closed-db';
    const stalledBuildId = 'build-stop-scheduler-stalled';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const stalledTask = insertOarTask(s, {
      buildId: stalledBuildId,
      phase: 'building',
      sessionStatus: 'stopping',
    });
    const s2 = bootServer();
    const closedTask = insertOarTask(s2, {
      buildId: closedDbBuildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop', { timeoutMs: 30_000 })).toEqual({
        delivered: true,
        status: 'stopping',
      });
      // Simulate timer firing 1 ms early relative to the persisted updatedAt timestamp.
      const stopping = sessionRow(s, buildId);
      if (stopping === undefined) throw new Error('missing stopping fixture');
      s.db
        .update(sessionTable)
        .set({ updatedAt: stopping.updatedAt + 1 })
        .where(eq(sessionTable.id, buildId))
        .run();

      // Also arm a timer whose database closes before the callback runs.
      const closedRow = sessionRow(s2, closedDbBuildId);
      if (closedRow === undefined) throw new Error('missing closed-db session fixture');
      expect(stopOarWorker(s2.svc, closedRow, 'stop', { timeoutMs: 30_000 })).toEqual({
        delivered: true,
        status: 'stopping',
      });
      closedTask.release();
      s2.dispose();

      // Advance exactly timeoutMs: timer fires 1ms early vs updatedAt and on closed s2.db.
      expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'needs_attention', closedAt: null });

      // Simulate a restarted server with a stale stopping row and no in-memory timer.
      const tickNow = nowMs() + 60_000;
      s.db
        .update(sessionTable)
        .set({ updatedAt: tickNow - 35_000 })
        .where(eq(sessionTable.id, stalledBuildId))
        .run();
      const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
      await scheduler.tick(tickNow);
      expect(sessionRow(s, stalledBuildId)).toMatchObject({
        status: 'needs_attention',
        closedAt: null,
      });
    } finally {
      vi.useRealTimers();
      task.release();
      stalledTask.release();
      s.dispose();
    }
  });

  test('F3: buffered records on a stopping session append without mutating status or forwarding, and an ended session refuses the append', async () => {
    const s = bootServer();
    seedCoordinatorThread(s, 'chief-thread-stop-buffered-records');
    const buildId = 'build-stop-buffered-records';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const token = machineToken(s, task.machineId);
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop')).toEqual({ delivered: true, status: 'stopping' });

      const appendRes = await s.app.request(`/api/machine/oar/sessions/${buildId}/append`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: buildId,
          runEpoch: 1,
          records: [
            {
              oarSeq: 0,
              at: 1,
              kind: 'question',
              payload: {
                requestId: 'q-while-stopping',
                questions: [{ header: 'Choice', question: 'Which?', options: [{ label: 'A' }] }],
              },
            },
            {
              oarSeq: 1,
              at: 2,
              kind: 'approval',
              payload: { requestId: 'a-while-stopping', text: 'Deploy to prod?' },
            },
            {
              oarSeq: 2,
              at: 3,
              kind: 'error',
              payload: { failure: 'rate_limit', reason: 'API rate limit exceeded' },
            },
          ],
        }),
      });
      expect(appendRes.status).toBe(200);
      expect(oarStreamStoreOf(s.ctx).readAll(buildId)).toHaveLength(3);
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'stopping', closedAt: null });
      expect(s.db.select().from(chiefMessage).all()).toEqual([]);
      expect(s.db.select().from(notificationTable).all()).toEqual([]);
      expect(quotaWaitForSession(s.svc, buildId)).toBeNull();

      // Terminal runner report still hits the stopping ack branch and settles without a failure wake.
      const ack = await postRunnerStatus(s, token, buildId, 'failed');
      expect(ack.status).toBe(200);
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'disposed',
        closedAt: expect.any(Number),
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
      expect(s.db.select().from(coordinatorInput).all()).toEqual([]);

      // Already-ended session refuses the append and writes nothing.
      const endedAppend = await s.app.request(`/api/machine/oar/sessions/${buildId}/append`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: buildId,
          runEpoch: 1,
          records: [
            {
              oarSeq: 3,
              at: 4,
              kind: 'question',
              payload: {
                requestId: 'q-after-disposed',
                questions: [{ header: 'Late', question: 'Late?', options: [{ label: 'B' }] }],
              },
            },
          ],
        }),
      });
      expect(endedAppend.status).toBe(409);
      expect(await endedAppend.json()).toMatchObject({ code: 'session_closed' });
      expect(oarStreamStoreOf(s.ctx).readAll(buildId)).toHaveLength(3);
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'disposed' });
      expect(s.db.select().from(chiefMessage).all()).toEqual([]);
    } finally {
      task.release();
      s.dispose();
    }
  });

  test('F4: hostToolWorkerSession and /api/machine/oar/attachments refuse disposed and stopping sessions', async () => {
    const s = bootServer();
    const sharedMachineId = insertMachine(s, { name: 'runner-f4-shared' });
    const token = machineToken(s, sharedMachineId);
    const liveTask = insertOarTask(s, {
      buildId: 'worker-f4-live',
      phase: 'building',
      sessionStatus: 'active',
      machineId: sharedMachineId,
    });
    const disposedTask = insertOarTask(s, {
      buildId: 'worker-f4-disposed',
      phase: 'stopped',
      sessionStatus: 'disposed',
      machineId: sharedMachineId,
    });
    const stoppingTask = insertOarTask(s, {
      buildId: 'worker-f4-stopping',
      phase: 'building',
      sessionStatus: 'stopping',
      machineId: sharedMachineId,
    });
    try {
      for (const closedId of ['worker-f4-disposed', 'worker-f4-stopping']) {
        const refusedApproval = await s.app.request('/api/machine/oar/approvals', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: closedId,
            runEpoch: 1,
            requestId: `req-f4-${closedId}`,
            text: 'Allow?',
          }),
        });
        expect(refusedApproval.status).toBe(409);

        const refusedAttach = await s.app.request('/api/machine/oar/attachments', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: closedId,
            runEpoch: 1,
            requestId: `req-f4-attach-${closedId}`,
            fileName: 'blocked.txt',
            caption: 'blocked',
            contentBase64: Buffer.from('blocked', 'utf8').toString('base64'),
          }),
        });
        expect(refusedAttach.status).toBe(409);
      }

      const approvalPromise = s.app.request('/api/machine/oar/approvals', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'worker-f4-live',
          runEpoch: 1,
          requestId: 'req-f4-approval',
          text: 'Allow?',
        }),
      });
      const cardId = 'oar-approval-worker-f4-live-req-f4-approval';
      let cardRow: typeof chiefMessage.$inferSelect | undefined;
      for (let i = 0; i < 40; i += 1) {
        cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
        if (cardRow !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(cardRow).toBeDefined();
      const answerRes = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/${cardId}/answer`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            answers: [{ header: 'Sensitive approval', choices: ['Approve'] }],
          }),
        },
      );
      expect(answerRes.status).toBe(200);
      const approvalRes = await approvalPromise;
      expect(approvalRes.status).toBe(200);
      expect(await approvalRes.json()).toMatchObject({
        requestId: 'req-f4-approval',
        approved: true,
      });

      const attachRes = await s.app.request('/api/machine/oar/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'worker-f4-live',
          runEpoch: 1,
          requestId: 'req-f4-attach-live',
          fileName: 'live-output.txt',
          caption: 'live output',
          contentBase64: Buffer.from('hello from live worker', 'utf8').toString('base64'),
        }),
      });
      expect(attachRes.status).toBe(200);
      const versions = s.db.select().from(designVersion).all();
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ todoId: liveTask.todoId });
    } finally {
      liveTask.release();
      disposedTask.release();
      stoppingTask.release();
      s.dispose();
    }
  });

  test('F6: retried failed or completed status reports on a disposed worker session are refused without filing failure settlement', async () => {
    const s = bootServer();
    seedCoordinatorThread(s, 'chief-thread-f6-disposed-retry');
    const buildId = 'build-f6-disposed-retry';
    const task = insertOarTask(s, {
      buildId,
      phase: 'building',
      sessionStatus: 'active',
    });
    const token = machineToken(s, task.machineId);
    try {
      const row = sessionRow(s, buildId);
      if (row === undefined) throw new Error('missing session fixture');
      expect(stopOarWorker(s.svc, row, 'stop')).toEqual({ delivered: true, status: 'stopping' });

      const ack = await postRunnerStatus(s, token, buildId, 'disposed');
      expect(ack.status).toBe(200);
      const disposed = sessionRow(s, buildId);
      expect(disposed).toMatchObject({ status: 'disposed', closedAt: expect.any(Number) });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });

      const retryFailed = await postRunnerStatus(s, token, buildId, 'failed');
      expect(retryFailed.status).toBe(409);
      expect(await retryFailed.json()).toMatchObject({ code: 'session_closed' });
      expect(sessionRow(s, buildId)).toMatchObject({
        status: 'disposed',
        updatedAt: disposed?.updatedAt,
      });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
      expect(s.db.select().from(coordinatorInput).all()).toEqual([]);
      expect(s.db.select().from(notificationTable).all()).toEqual([]);

      const retryCompleted = await postRunnerStatus(s, token, buildId, 'completed');
      expect(retryCompleted.status).toBe(409);
      expect(await retryCompleted.json()).toMatchObject({ code: 'session_closed' });
      expect(sessionRow(s, buildId)).toMatchObject({ status: 'disposed' });
      expect(getTodo(s.svc, task.todoId)).toMatchObject({ phase: 'stopped' });
    } finally {
      task.release();
      s.dispose();
    }
  });

  test.each(['stopping', 'disposed', 'failed', 'completed'] as const)(
    'F7: quota-wait releaseOne does not send input or flip a %s worker back to active',
    async (terminalOrStoppingStatus) => {
      const s = bootServer();
      const buildId = `build-f7-quota-${terminalOrStoppingStatus}`;
      const task = insertOarTask(s, {
        buildId,
        phase: 'building',
        sessionStatus: 'active',
      });
      try {
        applyOarQuotaWait(s.svc, {
          sessionId: buildId,
          teamId: s.team.id,
          block: {
            kind: 'quota',
            providerId: 'openai',
            reason: 'rate limited',
            retryAfterMs: 1_000,
          },
        });
        setQuotaResume(s.svc, buildId, true);
        s.db
          .update(sessionTable)
          .set({ status: terminalOrStoppingStatus })
          .where(eq(sessionTable.id, buildId))
          .run();
        task.events.length = 0;

        expect(await sweepQuotaWaitSteps(s.svc, nowMs() + 60_000)).toBe(0);
        expect(await releaseParkedSteps(s.svc, s.team.id, [buildId], null)).toEqual([]);
        expect(task.events).toEqual([]);
        expect(sessionRow(s, buildId)).toMatchObject({ status: terminalOrStoppingStatus });
      } finally {
        task.release();
        s.dispose();
      }
    },
  );
});
