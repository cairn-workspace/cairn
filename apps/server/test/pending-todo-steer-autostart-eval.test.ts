import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  attachment,
  chiefMessage,
  machine as machineTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import {
  resumeMemoryDeferredTodosForMachine,
  resumePrerequisiteDeferredTodos,
} from '../src/services/oar/memory-deferred-resume.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const lowMemoryMachineIds = vi.hoisted(() => new Set<string>());

vi.mock('../src/services/oar/oar-worker-dispatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/services/oar/oar-worker-dispatch.js')>();
  const [{ HttpError }, { DISPATCH_REJECT_CODES }, { eq: eqOp }, { machine }] = await Promise.all([
    import('../src/lib/errors.js'),
    import('@cairn/shared'),
    import('drizzle-orm'),
    import('../src/db/schema.js'),
  ]);
  return {
    ...actual,
    isRunnerEligibleForDispatch: (
      ...args: Parameters<typeof actual.isRunnerEligibleForDispatch>
    ) => {
      const [, runner] = args;
      if (lowMemoryMachineIds.has(runner.id)) return false;
      return actual.isRunnerEligibleForDispatch(...args);
    },
    dispatchOarWorker: async (...args: Parameters<typeof actual.dispatchOarWorker>) => {
      const [deps, input] = args;
      if (input.machineId !== undefined && lowMemoryMachineIds.has(input.machineId)) {
        throw new HttpError(
          409,
          'Runner memory critically low',
          DISPATCH_REJECT_CODES.runnerMemoryLow,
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
          throw new HttpError(
            409,
            'Runner memory critically low',
            DISPATCH_REJECT_CODES.runnerMemoryLow,
          );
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
  const runnerId = insertMachine(s, { name: 'runner-8452' });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, runnerId, () => {}));
  setRunnerMemory(s, runnerId, 4096);
  const chiefDeps = { db: s.db, hub: s.hub, user: s.user };
  const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, s.team.id)).id;
  return { s, runnerId, threadId };
}

describe('#8452 pending todo message_task verbatim attachments and autoStartAfterTodoId', () => {
  test('message_task on pending todo preserves verbatim owner text + attachments and auto-starts when prerequisite completes', async () => {
    const { s, runnerId, threadId } = createHarness();
    const attId = 'att_owner_8452';
    s.db
      .insert(attachment)
      .values({
        id: attId,
        teamId: s.team.id,
        storageKey: `${s.team.id}/${attId}.png`,
        fileName: 'mockup.png',
        mimeType: 'image/png',
        sizeBytes: 128,
        createdBy: s.user.id,
        grantId: `grant-${attId}`,
        scope: 'message',
        status: 'ready',
        createdAt: nowMs(),
      })
      .run();
    const msgId = 'msg_owner_8452';
    s.db
      .insert(chiefMessage)
      .values({
        id: msgId,
        threadId,
        role: 'user',
        content: `Please match this header layout ![mockup](attachment:${attId})`,
        createdAt: nowMs(),
      })
      .run();

    const prereq = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-8452',
    }).invoke({
      title: 'Prerequisite schema migration',
      prompt: 'Add schema column',
      start: false,
    })) as { todoId: string };

    const pending = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-8452',
    }).invoke({
      title: 'Header redesign',
      prompt: 'Update header component',
      start: false,
      machineId: runnerId,
    })) as { todoId: string };

    await expect(
      testCoordinatorMcpTool(s, 'message_task', { threadId, sessionId: 'coord-8452' }).invoke({
        taskId: pending.todoId,
        text: 'Self cycle check',
        autoStartAfterTodoId: pending.todoId,
      }),
    ).rejects.toThrow();

    const updated = (await testCoordinatorMcpTool(s, 'message_task', {
      threadId,
      sessionId: 'coord-8452',
      turnOwnerMessageIds: () => [msgId],
    }).invoke({
      taskId: pending.todoId,
      text: 'Coordinator clue: check Header.tsx',
      autoStartAfterTodoId: prereq.todoId,
    })) as Record<string, unknown>;

    expect(updated.ok).toBe(true);
    expect(updated.mode).toBe('up_next_updated');
    expect(updated.autoStartAfterTodoId).toBe(prereq.todoId);

    const pendingRow = s.db.select().from(todoTable).where(eq(todoTable.id, pending.todoId)).get();
    expect(pendingRow?.userSpecAttachmentIds).toContain(attId);
    expect(
      pendingRow?.request?.segments.some((seg) =>
        seg.text.includes('Please match this header layout'),
      ),
    ).toBe(true);
    expect(pendingRow?.request?.segments.some((seg) => seg.text.includes('Coordinator clue'))).toBe(
      false,
    );
    expect(pendingRow?.routeOverride?.deferredStart?.reason).toBe('prerequisite_todo');
    expect(pendingRow?.routeOverride?.deferredStart?.afterTodoId).toBe(prereq.todoId);

    const resumed = await resumePrerequisiteDeferredTodos(s.ctx, s.team.id, prereq.todoId);
    expect(resumed).toBe(1);
    const secondRun = await resumePrerequisiteDeferredTodos(s.ctx, s.team.id, prereq.todoId);
    expect(secondRun).toBe(0);

    const startedRow = s.db.select().from(todoTable).where(eq(todoTable.id, pending.todoId)).get();
    expect(startedRow?.latestBuildId).toBeTruthy();
    expect(startedRow?.routeOverride?.deferredStart).toBeUndefined();
    const sessionMeta = oarStreamStoreOf(s.ctx).readSessionMetadata(startedRow!.latestBuildId!);
    expect(sessionMeta?.grantedAttachmentIds).toContain(attId);
    expect(sessionMeta?.prompt).toContain('Please match this header layout');
  });

  test('prerequisite completion under runner memory pressure falls back to runner_memory_low and auto-starts on recovery', async () => {
    const { s, runnerId, threadId } = createHarness();
    const prereq = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-8452-mem',
    }).invoke({ title: 'Prereq build', prompt: 'Build base package', start: false })) as {
      todoId: string;
    };

    const pending = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: 'coord-8452-mem',
    }).invoke({
      title: 'Dependent build',
      prompt: 'Build dependent package',
      start: false,
      machineId: runnerId,
      autoStartAfterTodoId: prereq.todoId,
    })) as { todoId: string };

    setRunnerMemory(s, runnerId, 256);
    const resumedLow = await resumePrerequisiteDeferredTodos(s.ctx, s.team.id, prereq.todoId);
    expect(resumedLow).toBe(0);

    const deferredRow = s.db.select().from(todoTable).where(eq(todoTable.id, pending.todoId)).get();
    expect(deferredRow?.latestBuildId).toBeNull();
    expect(deferredRow?.routeOverride?.deferredStart?.reason).toBe('runner_memory_low');

    setRunnerMemory(s, runnerId, 4096);
    const resumedRecovered = await resumeMemoryDeferredTodosForMachine(s.ctx, s.team.id, runnerId);
    expect(resumedRecovered).toBe(1);

    const launchedRow = s.db.select().from(todoTable).where(eq(todoTable.id, pending.todoId)).get();
    expect(launchedRow?.latestBuildId).toBeTruthy();
  });
});
