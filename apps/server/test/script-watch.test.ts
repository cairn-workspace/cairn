import { MACHINE_API_ROUTES, SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  project,
  schedule,
  session as sessionTable,
  team,
  todo,
} from '../src/db/schema.js';
import { listReclaimableMachineWorkspaces } from '../src/machines/machine-workspaces.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { createScheduler } from '../src/state/schedules/scheduler.js';
import { syncActiveScriptWatchesForMachine } from '../src/state/schedules/script-watch.js';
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
  const machineId = insertMachine(s, { name: 'script-watch-runner' });
  const otherMachineId = insertMachine(s, { name: 'script-watch-other-runner' });
  const token = machineToken(s, machineId);
  const otherToken = machineToken(s, otherMachineId);
  servers.push(s);
  return { s, machineId, otherMachineId, token, otherToken };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupWorkerTask(
  s: TestServer,
  machineId: string,
  opts: { phase?: 'building' | 'waiting_merge'; sessionStatus?: 'active' | 'warm_idle' } = {},
) {
  const projectId = await postProject(
    s.app,
    `script-proj-${Math.random().toString(36).slice(2, 7)}`,
  );
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Wait on external script',
    spec: 'Use daemon script probe',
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
      status: opts.sessionStatus ?? 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .update(todo)
    .set({ latestBuildId: workerId, phase: opts.phase ?? 'building' })
    .where(eq(todo.id, todoId))
    .run();
  return { projectId, todoId, workerId };
}

function postMachine(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('daemon-side watch(kind="script") server routes and lifecycle (#9148)', () => {
  test('validates bounds and rejects unsafe regex, enforces concurrency cap, pushes start/stop on create/cancel/replace', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupWorkerTask(s, machineId);
    const pushedEvents: Array<{ machineId: string; event: Record<string, unknown> }> = [];
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = (id, ev) => {
      pushedEvents.push({ machineId: id, event: ev as Record<string, unknown> });
      return true;
    };

    const tooFast = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: workerId,
      runEpoch: 1,
      command: 'true',
      intervalSeconds: 1,
    });
    expect(tooFast.status).toBe(400);

    const badProbeTimeout = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: workerId,
      runEpoch: 1,
      command: 'true',
      probeTimeoutSeconds: 120,
    });
    expect(badProbeTimeout.status).toBe(400);

    const unsafeRegex = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: workerId,
      runEpoch: 1,
      command: 'echo ok',
      expectStdoutRegex: '(a+)+$',
    });
    expect(unsafeRegex.status).toBe(400);

    const createdRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: workerId,
      runEpoch: 1,
      command: 'test -f /tmp/ready && echo READY',
      intervalSeconds: 5,
      probeTimeoutSeconds: 5,
      timeoutSeconds: 120,
      note: 'Resume when ready',
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as {
      id: string;
      kind: string;
      machineId: string;
      triggerSpec: { scriptProbe: { command: string }; wait: { timeoutMs: number } };
    };
    expect(created.kind).toBe('event');
    expect(created.machineId).toBe(machineId);
    expect(created.triggerSpec.scriptProbe.command).toBe('test -f /tmp/ready && echo READY');
    expect(created.triggerSpec.wait.timeoutMs).toBe(120_000);
    expect(pushedEvents.at(-1)).toMatchObject({
      machineId,
      event: {
        type: 'machine.watch.script.start',
        watchId: created.id,
        command: 'test -f /tmp/ready && echo READY',
        intervalMs: 5_000,
        probeTimeoutMs: 5_000,
      },
    });

    // Replacing the todo's watch with a new watch stops the previous script watch on the runner.
    const replacedRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'timer',
      sessionId: workerId,
      runEpoch: 1,
      delaySeconds: 120,
      note: 'Switch to timer',
    });
    expect(replacedRes.status).toBe(200);
    expect(
      pushedEvents.some(
        (e) => e.event.type === 'machine.watch.script.stop' && e.event.watchId === created.id,
      ),
    ).toBe(true);

    // Concurrency cap per machine.
    const fillerTasks: string[] = [];
    for (let i = 0; i < SCRIPT_PROBE_MAX_CONCURRENT_PER_MACHINE; i += 1) {
      const task = await setupWorkerTask(s, machineId);
      fillerTasks.push(task.workerId);
      const r = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: task.workerId,
        runEpoch: 1,
        command: 'false',
        intervalSeconds: 10,
      });
      expect(r.status).toBe(200);
    }
    const overflowTask = await setupWorkerTask(s, machineId);
    const overflow = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: overflowTask.workerId,
      runEpoch: 1,
      command: 'false',
      intervalSeconds: 10,
    });
    expect(overflow.status).toBe(429);
  });

  test('syncs only active unexpired script watches for the reconnecting machine (sibling isolation)', async () => {
    const { s, machineId, otherMachineId, token, otherToken } = boot();
    const t1 = await setupWorkerTask(s, machineId);
    const t2 = await setupWorkerTask(s, machineId);
    const tOther = await setupWorkerTask(s, otherMachineId);

    const pushed: Array<{ machineId: string; event: Record<string, unknown> }> = [];
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = (id, ev) => {
      pushed.push({ machineId: id, event: ev as Record<string, unknown> });
      return true;
    };

    const w1 = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: t1.workerId,
        runEpoch: 1,
        command: 'echo w1',
      })
    ).json()) as { id: string };
    const w2 = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: t2.workerId,
        runEpoch: 1,
        command: 'echo w2',
      })
    ).json()) as { id: string };
    const wOther = (await (
      await postMachine(s, otherToken, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: tOther.workerId,
        runEpoch: 1,
        command: 'echo other',
      })
    ).json()) as { id: string };

    // Disable w2 so it must NOT be re-pushed on reconnect.
    s.db.update(schedule).set({ enabled: false }).where(eq(schedule.id, w2.id)).run();
    pushed.length = 0;

    const synced = syncActiveScriptWatchesForMachine(s.db, s.machineHub, machineId);
    expect(synced).toBe(1);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.machineId).toBe(machineId);
    expect(pushed[0]?.event.watchId).toBe(w1.id);
    expect(pushed.some((p) => p.event.watchId === w2.id || p.event.watchId === wOther.id)).toBe(
      false,
    );
  });

  test('ingests daemon script event with ownership check, dedup, warm_idle waiting_merge wake, and auto-disable', async () => {
    const { s, machineId, otherMachineId, token, otherToken } = boot();
    const { todoId, workerId } = await setupWorkerTask(s, machineId, {
      phase: 'waiting_merge',
      sessionStatus: 'warm_idle',
    });
    const sent: Array<Record<string, unknown>> = [];
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = (_id, ev) => {
      sent.push(ev as Record<string, unknown>);
      return true;
    };

    const created = (await (
      await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
        action: 'create',
        kind: 'script',
        sessionId: workerId,
        runEpoch: 1,
        command: 'echo SIGNAL_READY',
        intervalSeconds: 5,
        timeoutSeconds: 120,
        note: 'Script condition matched!',
      })
    ).json()) as { id: string };

    // Wrong machine cannot report event for another machine's watch.
    const wrongMachineRes = await postMachine(s, otherToken, MACHINE_API_ROUTES.watchScriptEvent, {
      watchId: created.id,
      deliveryId: 'del-wrong',
      outcome: 'matched',
      probeCount: 2,
      elapsedMs: 5_000,
      exitCode: 0,
      summary: 'spoofed',
      reason: null,
    });
    expect(wrongMachineRes.status).toBe(200);
    expect(await wrongMachineRes.json()).toEqual({ result: 'ignored' });

    const okRes = await postMachine(s, token, MACHINE_API_ROUTES.watchScriptEvent, {
      watchId: created.id,
      deliveryId: 'del-ok-1',
      outcome: 'matched',
      probeCount: 3,
      elapsedMs: 10_200,
      exitCode: 0,
      summary: 'SIGNAL_READY',
      reason: null,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ result: 'fired' });

    const dupRes = await postMachine(s, token, MACHINE_API_ROUTES.watchScriptEvent, {
      watchId: created.id,
      deliveryId: 'del-ok-1',
      outcome: 'matched',
      probeCount: 3,
      elapsedMs: 10_200,
      exitCode: 0,
      summary: 'SIGNAL_READY',
      reason: null,
    });
    expect(await dupRes.json()).toEqual({ result: 'duplicate' });

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(Date.now() + 1_000);

    const wakeEvent = sent.find((ev) => ev.type === 'oar.worker.input' || ev.type === 'oar.worker');
    expect(wakeEvent).toBeDefined();
    expect(wakeEvent?.sessionId).toBe(workerId);
    const wakeText = String(wakeEvent?.text ?? wakeEvent?.prompt ?? '');
    expect(wakeText).toContain('Script condition matched!');
    expect(wakeText).toContain('<external_event_payload source="script_watch">');
    expect(wakeText).toContain('SIGNAL_READY');
    expect(
      sent.some((ev) => ev.type === 'machine.watch.script.stop' && ev.watchId === created.id),
    ).toBe(true);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(false);
    expect(after?.lastWebhookPayload).toBeNull();
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.latestBuildId).toBe(workerId);
    expect(otherMachineId).toBeTruthy();
  });

  test('server-side timeout wakes coordinator/worker and stops daemon probe when no event arrives before timeoutSeconds', async () => {
    const { s, machineId } = boot();
    const projectId = await postProject(s.app, 'coord-script-proj');
    s.db.update(project).set({ localPath: s.dataDir }).where(eq(project.id, projectId)).run();
    const now = Date.now();
    s.db
      .insert(chief)
      .values({ id: 'chief-script', teamId: s.team.id, userId: s.user.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-script',
        chiefId: 'chief-script',
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: 'Script Coord Thread',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-thread-script',
        sessionOpenedAt: now,
        archivedAt: null,
      })
      .run();

    const pushed: Array<Record<string, unknown>> = [];
    s.machineHub.isConnected = (id) => id === machineId;
    s.machineHub.sendToMachine = (id, ev) => {
      if (id === machineId) pushed.push(ev as Record<string, unknown>);
      return id === machineId;
    };

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'sess-thread-script',
      threadId: 'thread-script',
      projectId,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const watchTool = tools.find((t) => t.name === 'watch');
    const created = (await watchTool?.invoke({
      action: 'create',
      kind: 'script',
      command: 'test -f /never',
      intervalSeconds: 5,
      timeoutSeconds: 30,
      note: 'Check deploy script timeout',
    })) as { id: string; nextRunAt: number };
    expect(created.id).toBeTruthy();

    // Cross-team cancel must fail.
    s.db.insert(team).values({ id: 'team-other-s', name: 'Other', createdAt: now }).run();
    const otherTools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: 'team-other-s',
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'sess-other-s',
      threadId: 'thread-other-s',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    await expect(
      otherTools.find((t) => t.name === 'watch')?.invoke({ action: 'cancel', watchId: created.id }),
    ).rejects.toThrow(/not found/i);

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(created.nextRunAt + 1_000);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(false);
    expect(
      pushed.some((ev) => ev.type === 'machine.watch.script.stop' && ev.watchId === created.id),
    ).toBe(true);
    const messages = s.db.select().from(chiefMessage).all();
    expect(messages.some((m) => JSON.stringify(m.content).includes('timed out'))).toBe(true);
  });

  test('protects a stopped worker workspace from reclamation while an active script watch exists', async () => {
    const { s, machineId, token } = boot();
    s.machineHub.isConnected = () => true;
    s.machineHub.sendToMachine = () => true;
    const { todoId, workerId } = await setupWorkerTask(s, machineId, {
      phase: 'building',
      sessionStatus: 'active',
    });
    const now = Date.now();

    const createRes = await postMachine(s, token, MACHINE_API_ROUTES.oarWatch, {
      action: 'create',
      kind: 'script',
      sessionId: workerId,
      runEpoch: 1,
      command: 'test -f /tmp/ready',
      intervalSeconds: 5,
      timeoutSeconds: 120,
      note: 'Keep workspace alive',
    });
    expect(createRes.ok).toBe(true);
    const created = (await createRes.json()) as { id: string };
    expect(created.id).toBeTruthy();

    s.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, todoId)).run();
    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, workerId))
      .run();

    expect(
      listReclaimableMachineWorkspaces(s.db, {
        machineId,
        teamId: s.team.id,
        conversationIds: [workerId],
        now: now + 10_000,
      }),
    ).toEqual([]);

    s.db.update(schedule).set({ enabled: false }).where(eq(schedule.id, created.id)).run();

    expect(
      listReclaimableMachineWorkspaces(s.db, {
        machineId,
        teamId: s.team.id,
        conversationIds: [workerId],
        now: now + 10_000,
      }),
    ).toEqual([workerId]);
  });
});
