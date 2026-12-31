import { CHIEF_NOTICE_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, machine, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { resumeAndPublishQueuedWorkers } from '../src/routes/machine-auth.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/service.js';
import { resumeMemoryDeferredTodosForMachine } from '../src/runtime/oar/memory-deferred-resume.js';
import {
  bootServer,
  insertMachine,
  postProject,
  seedTaskModel,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function markMachineOffline(s: TestServer, id: string) {
  s.db.update(machine).set({ online: false }).where(eq(machine.id, id)).run();
}

function markMachineOnlineAndConnect(s: TestServer, id: string) {
  s.db.update(machine).set({ online: true }).where(eq(machine.id, id)).run();
  s.machineHub.subscribeMachine(s.team.id, id, () => {});
}

describe('G02 offline-machine deterministic reconnect auto-resume', () => {
  test('dispatch_task(start:false, machineId=offline) persists deferredStart.runner_offline, resumes only on target reconnect, strips deferredStart, and sends 1 silent notice only when resumed', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'Cairn', { localPath: '/tmp/cairn-g02-offline' });
    const otherId = insertMachine(s, { name: 'tw-dev' });
    const targetId = insertMachine(s, { name: 'macmini' });
    markMachineOnlineAndConnect(s, otherId);
    markMachineOffline(s, targetId);
    seedTaskModel(s);

    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);
    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    const mcpDeps = {
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: dispatchDeps.store,
      sessionId: 'coord-g02',
      threadId: thread.id,
      projectId,
      dataDir: s.dataDir,
      attachmentsDir: s.attachmentsDir,
    };
    const runtime = createCoordinatorDispatchRuntime(mcpDeps);

    const saved = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Dark Mode 截图排查',
      prompt: '检查深色模式设置页截图',
      machineId: targetId,
      start: false,
    })) as { todoId: string; started: boolean };
    expect(saved.started).toBe(false);

    const parkedTodo = s.db.select().from(todo).where(eq(todo.id, saved.todoId)).get();
    expect(parkedTodo?.routeOverride?.machineId).toBe(targetId);
    expect(parkedTodo?.routeOverride?.deferredStart?.reason).toBe('runner_offline');
    expect(parkedTodo?.routeOverride?.deferredStart?.threadId).toBe(thread.id);

    // Unrelated online machine must NOT claim or start the pinned offline task.
    const onOther = await resumeMemoryDeferredTodosForMachine(s.ctx, s.team.id, otherId);
    expect(onOther).toBe(0);
    expect(
      s.db.select().from(todo).where(eq(todo.id, saved.todoId)).get()?.latestBuildId,
    ).toBeNull();
    const noticesBefore = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, thread.id))
      .all()
      .filter((m) => m.id.startsWith('notice-offline-resume-'));
    expect(noticesBefore).toHaveLength(0);

    // Target machine reconnects -> deterministically resumes task, strips deferredStart, inserts 1 silent notice.
    markMachineOnlineAndConnect(s, targetId);
    const onTarget = await resumeMemoryDeferredTodosForMachine(s.ctx, s.team.id, targetId);
    expect(onTarget).toBe(1);

    const resumedTodo = s.db.select().from(todo).where(eq(todo.id, saved.todoId)).get();
    expect(resumedTodo?.latestBuildId).not.toBeNull();
    expect(resumedTodo?.routeOverride?.deferredStart).toBeUndefined();

    const notices = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, thread.id))
      .all()
      .filter((m) => m.id.startsWith('notice-offline-resume-'));
    expect(notices).toHaveLength(1);
    const noticeJson =
      typeof notices[0]?.content === 'string'
        ? JSON.parse(notices[0].content)
        : notices[0]?.content;
    expect(noticeJson).toMatchObject({
      kind: CHIEF_NOTICE_KIND,
      provenance: `machine_reconnect:${targetId}`,
    });
    expect(String(noticeJson.message)).toContain('macmini');

    // Idle reconnect must produce zero additional notices.
    const idleAgain = await resumeMemoryDeferredTodosForMachine(s.ctx, s.team.id, targetId);
    expect(idleAgain).toBe(0);
    const noticesAfterIdle = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, thread.id))
      .all()
      .filter((m) => m.id.startsWith('notice-offline-resume-'));
    expect(noticesAfterIdle).toHaveLength(1);
  });

  test('parked_offline worker session pinned to target machine resumes when that machine reconnects', () => {
    const s = boot();
    const otherId = insertMachine(s, { name: 'tw-dev-2' });
    const targetId = insertMachine(s, { name: 'macmini-2' });
    markMachineOnlineAndConnect(s, otherId);
    markMachineOffline(s, targetId);
    seedTaskModel(s);

    const now = nowMs();
    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    const sid = 'sess-parked-pinned';
    s.db
      .insert(session)
      .values({
        id: sid,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId: targetId,
        status: 'parked_offline',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    dispatchDeps.store.writeSessionMetadata(sid, {
      prompt: 'Check macOS screenshot layout',
      projectId: null,
      model: 'claude-sonnet-5-5',
    });

    // Unrelated machine must leave pinned session parked.
    resumeAndPublishQueuedWorkers(s.ctx, s.team.id, otherId);
    expect(s.db.select().from(session).where(eq(session.id, sid)).get()?.status).toBe(
      'parked_offline',
    );

    // Target reconnect resumes the pinned session.
    markMachineOnlineAndConnect(s, targetId);
    resumeAndPublishQueuedWorkers(s.ctx, s.team.id, targetId);
    const after = s.db.select().from(session).where(eq(session.id, sid)).get();
    expect(after?.status).not.toBe('parked_offline');
  });
});
