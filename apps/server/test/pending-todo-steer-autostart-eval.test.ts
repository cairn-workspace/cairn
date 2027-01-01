import { createHash } from 'node:crypto';
import { DISPATCH_REJECT_CODES, MACHINE_API_ROUTES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  attachment,
  chiefMessage,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import {
  resumeMemoryDeferredTodosForMachine,
  resumePrerequisiteDeferredTodos,
} from '../src/runtime/oar/memory-deferred-resume.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const lowMemoryMachineIds = vi.hoisted(() => new Set<string>());

vi.mock('../src/runtime/oar/oar-worker-dispatch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/runtime/oar/oar-worker-dispatch.js')>();
  const [{ HttpError }, { DISPATCH_REJECT_CODES: rejectCodes }, { eq: eqOp }, { machine }] =
    await Promise.all([
      import('../src/lib/errors.js'),
      import('@cairn/shared'),
      import('drizzle-orm'),
      import('../src/db/schema.js'),
    ]);
  return {
    ...actual,
    isRunnerEligibleForDispatch: (
      ...args: Parameters<typeof actual.isRunnerEligibleForDispatch>
    ) =>
      lowMemoryMachineIds.has(args[1].id) ? false : actual.isRunnerEligibleForDispatch(...args),
    dispatchOarWorker: async (...args: Parameters<typeof actual.dispatchOarWorker>) => {
      const [deps, input] = args;
      if (input.machineId !== undefined && lowMemoryMachineIds.has(input.machineId)) {
        throw new HttpError(
          409,
          `Runner ${input.machineId} low memory`,
          rejectCodes.runnerMemoryLow,
        );
      }
      if (input.machineId === undefined) {
        const connected = deps.db
          .select()
          .from(machine)
          .where(eqOp(machine.teamId, deps.teamId))
          .all()
          .filter((m) => m.online && m.retiredAt === null && deps.machineHub.isConnected(m.id));
        if (connected.length > 0 && connected.every((m) => lowMemoryMachineIds.has(m.id))) {
          throw new HttpError(409, 'Runner memory critically low', rejectCodes.runnerMemoryLow);
        }
      }
      return actual.dispatchOarWorker(...args);
    },
  };
});

const disposables: Array<() => void> = [];
afterEach(() => {
  lowMemoryMachineIds.clear();
  for (const dispose of disposables.splice(0)) dispose();
});

function setRunnerMemory(s: TestServer, machineId: string, memoryAvailableMb: number): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!row) throw new Error(`missing machine ${machineId}`);
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        hardware: {
          cpuCores: 8,
          memoryTotalMb: 16384,
          memoryAvailableMb,
          loadAvg1: 1,
          diskFreeMb: 20_000,
        },
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
  if (memoryAvailableMb < 640) lowMemoryMachineIds.add(machineId);
  else lowMemoryMachineIds.delete(machineId);
}

function createHarness() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const runnerA = insertMachine(s, { name: 'runner-a' });
  const runnerToken = `token-${runnerA}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: createHash('sha256').update(runnerToken).digest('hex') })
    .where(eq(machineTable.id, runnerA))
    .run();
  disposables.push(s.machineHub.subscribeMachine(s.team.id, runnerA, () => {}));
  setRunnerMemory(s, runnerA, 8192);
  const projectId = 'proj-autostart-8452';
  s.db
    .insert(projectTable)
    .values({ id: projectId, teamId: s.team.id, name: 'cairn', baseBranch: 'main' })
    .run();
  const chief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const threadId = coordinatorThreadRow({ db: s.db, hub: s.hub, user: s.user }, chief).id;
  const insertMsg = (id: string, text: string) => {
    s.db
      .insert(chiefMessage)
      .values({
        id,
        threadId,
        role: 'user',
        content: text,
        origin: 'user',
        sentByAgent: null,
        createdAt: nowMs(),
      })
      .run();
  };
  const insertAttachment = (id: string, fileName = 'mock.png') => {
    s.db
      .insert(attachment)
      .values({
        id,
        teamId: s.team.id,
        createdBy: s.user.id,
        fileName,
        mimeType: 'image/png',
        sizeBytes: 128,
        storageKey: `${s.team.id}/${id}.png`,
        grantId: `grant-${id}`,
        scope: 'message',
        status: 'ready',
        createdAt: nowMs(),
      })
      .run();
    return `![${fileName}](attachment:${s.team.id}/${id}.png)`;
  };
  const tool = (name: 'dispatch_task' | 'message_task', turnIds?: readonly string[]) =>
    testCoordinatorMcpTool(s, name, {
      threadId,
      projectId,
      sessionId: 'coord-sess-8452',
      ...(turnIds !== undefined ? { turnOwnerMessageIds: () => turnIds } : {}),
    });
  const workerSessions = () =>
    s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.teamId, s.team.id))
      .all()
      .filter((r) => r.kind === 'worker');
  return {
    s,
    runnerA,
    runnerToken,
    projectId,
    threadId,
    insertMsg,
    insertAttachment,
    tool,
    workerSessions,
  };
}

describe('pending todo message_task verbatim attachments and autoStartAfterTaskId (#8452)', () => {
  test('message_task preserves verbatim owner text+attachment without Coordinator prose leakage and auto-starts once prerequisite completes', async () => {
    const h = createHarness();
    h.insertMsg('msg-prereq', 'Build the base schema migration first');
    const prereq = (await h.tool('dispatch_task', ['msg-prereq']).invoke({
      title: 'Base schema migration',
      machineId: h.runnerA,
    })) as { taskId: string; workerSessionId: string };

    h.insertMsg('msg-dep-init', 'Update settings UI after schema lands');
    const dep = (await h.tool('dispatch_task', ['msg-dep-init']).invoke({
      title: 'Settings UI update',
      start: false,
      machineId: h.runnerA,
      autoStartAfterTaskId: prereq.taskId,
    })) as { taskId: string; started: boolean };
    expect(dep.started).toBe(false);

    const attToken = h.insertAttachment('att-ui-shot', 'settings-mockup.png');
    h.insertMsg('msg-dep-followup', `Match this exact spacing\n${attToken}`);
    const note = 'Coordinator clue: check apps/nsh/src/features/settings.tsx';
    const updated = (await h.tool('message_task', ['msg-dep-followup']).invoke({
      taskId: dep.taskId,
      text: note,
      scopeQuotes: ['Match this exact spacing'],
      autoStartAfterTaskId: prereq.taskId,
    })) as Record<string, unknown>;
    expect(updated).toMatchObject({
      ok: true,
      started: false,
      mode: 'up_next_updated',
      taskId: dep.taskId,
    });

    const pendingRow = h.s.db.select().from(todoTable).where(eq(todoTable.id, dep.taskId)).get();
    expect(pendingRow?.phase).toBe('todo');
    expect(pendingRow?.userSpecAttachmentIds).toContain('att-ui-shot');
    expect(pendingRow?.routeOverride?.deferredStart).toMatchObject({
      reason: 'prerequisite_task',
      afterTaskId: prereq.taskId,
    });
    const segTexts = (pendingRow?.request?.segments ?? []).map((seg) => seg.text);
    expect(segTexts.some((t) => t.includes('Match this exact spacing'))).toBe(true);
    expect(segTexts.some((t) => t.includes(attToken))).toBe(true);
    expect(segTexts.some((t) => t.includes(note))).toBe(false);
    expect(pendingRow?.request?.briefing).toContain(note);

    const [r1, r2] = await Promise.all([
      resumePrerequisiteDeferredTodos(h.s.ctx, h.s.team.id, prereq.taskId),
      resumePrerequisiteDeferredTodos(h.s.ctx, h.s.team.id, prereq.taskId),
    ]);
    expect(r1 + r2).toBe(1);
    const launched = h.s.db.select().from(todoTable).where(eq(todoTable.id, dep.taskId)).get();
    expect(launched?.phase).toBe('building');
    expect(launched?.latestBuildId).not.toBeNull();
    expect(launched?.routeOverride?.deferredStart).toBeUndefined();
    expect(h.workerSessions()).toHaveLength(2);
  });

  test('prerequisite completion falls back to runner_memory_low under pressure and auto-starts on recovery via status route', async () => {
    const h = createHarness();
    h.insertMsg('msg-p2', 'Run backend refactor');
    const prereq = (await h.tool('dispatch_task', ['msg-p2']).invoke({
      title: 'Backend refactor',
      machineId: h.runnerA,
    })) as { taskId: string; workerSessionId: string };
    h.insertMsg('msg-d2', 'Run follow-up integration check');
    const dep = (await h.tool('dispatch_task', ['msg-d2']).invoke({
      title: 'Follow-up check',
      start: false,
      machineId: h.runnerA,
      autoStartAfterTaskId: prereq.taskId,
    })) as { taskId: string };

    await expect(
      h.tool('message_task', []).invoke({
        taskId: dep.taskId,
        text: 'self',
        autoStartAfterTaskId: dep.taskId,
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      h.tool('message_task', []).invoke({
        taskId: dep.taskId,
        text: 'missing',
        autoStartAfterTaskId: 'todo-missing',
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      h.tool('dispatch_task', []).invoke({
        title: 'Bad',
        prompt: 'x',
        autoStartAfterTaskId: prereq.taskId,
      }),
    ).rejects.toMatchObject({ status: 400 });

    h.s.db.update(todoTable).set({ hasChanges: true }).where(eq(todoTable.id, prereq.taskId)).run();
    setRunnerMemory(h.s, h.runnerA, 256);
    const prereqSession = h.s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, prereq.workerSessionId))
      .get();
    const statusUrl = MACHINE_API_ROUTES.oarSessionStatus.replace(':id', prereq.workerSessionId);
    const res = await h.s.app.request(statusUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.runnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: prereq.workerSessionId,
        status: 'completed',
        runEpoch: prereqSession?.runEpoch ?? 0,
      }),
    });
    expect(res.status).toBe(200);

    const deferred = h.s.db.select().from(todoTable).where(eq(todoTable.id, dep.taskId)).get();
    expect(deferred?.phase).toBe('todo');
    expect(deferred?.routeOverride?.deferredStart?.reason).toBe(
      DISPATCH_REJECT_CODES.runnerMemoryLow,
    );

    setRunnerMemory(h.s, h.runnerA, 8192);
    expect(await resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA)).toBe(1);
    const launched = h.s.db.select().from(todoTable).where(eq(todoTable.id, dep.taskId)).get();
    expect(launched?.phase).toBe('building');
    expect(launched?.routeOverride?.deferredStart).toBeUndefined();
  });
});
