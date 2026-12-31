import { DISPATCH_REJECT_CODES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  attachment,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { resumeAndPublishQueuedWorkers } from '../src/routes/machine-auth.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { searchCoordinatorHistory } from '../src/runtime/coordinator/thread-search-index.js';
import { resumeMemoryDeferredTodosForMachine } from '../src/runtime/oar/memory-deferred-resume.js';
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
    ) => {
      const [, runner] = args;
      if (lowMemoryMachineIds.has(runner.id)) return false;
      return actual.isRunnerEligibleForDispatch(...args);
    },
    dispatchOarWorker: async (...args: Parameters<typeof actual.dispatchOarWorker>) => {
      const [deps, input] = args;
      if (input.machineId !== undefined) {
        if (lowMemoryMachineIds.has(input.machineId)) {
          throw new HttpError(
            409,
            `Runner ${input.machineId} 可用内存不足`,
            rejectCodes.runnerMemoryLow,
          );
        }
      } else {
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

function setRunnerMemory(
  s: TestServer,
  machineId: string,
  memoryAvailableMb: number,
  memoryTotalMb = 16384,
): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!row) throw new Error(`missing machine ${machineId}`);
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        hardware: {
          cpuCores: 8,
          memoryTotalMb,
          memoryAvailableMb,
          loadAvg1: 1,
          diskFreeMb: 20_000,
        },
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
  if (memoryAvailableMb < 640) {
    lowMemoryMachineIds.add(machineId);
  } else {
    lowMemoryMachineIds.delete(machineId);
  }
}

function createHarness() {
  const s = bootServer();
  disposables.push(() => s.dispose());

  const runnerA = insertMachine(s, { name: 'runner-a' });
  const dispatchedEvents: Array<{ machineId: string; event: Record<string, unknown> }> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, runnerA, (ev) => {
      dispatchedEvents.push({ machineId: runnerA, event: ev as Record<string, unknown> });
    }),
  );
  setRunnerMemory(s, runnerA, 8192);

  const projectId = 'proj-defer-steer';
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 'cairn',
      baseBranch: 'main',
    })
    .run();

  const chiefDeps = { db: s.db, hub: s.hub, user: s.user };
  const chief = ensureChief(chiefDeps, s.team.id);
  const threadId = coordinatorThreadRow(chiefDeps, chief).id;

  const insertMsg = (
    id: string,
    opts: {
      thread?: string;
      role?: 'user' | 'assistant' | 'system';
      origin?: 'user' | 'synthetic' | 'task-prompt' | null;
      sentByAgent?: boolean | null;
      text: string;
      createdAt?: number;
    },
  ) => {
    s.db
      .insert(chiefMessage)
      .values({
        id,
        threadId: opts.thread ?? threadId,
        role: opts.role ?? 'user',
        content: opts.text,
        origin: opts.origin === undefined ? 'user' : opts.origin,
        sentByAgent: opts.sentByAgent ?? null,
        createdAt: opts.createdAt ?? nowMs(),
      })
      .run();
  };

  const insertAttachment = (id: string, fileName = 'spec.png') => {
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

  const dispatchTool = (turnIds?: readonly string[]) =>
    testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      projectId,
      sessionId: 'coord-sess-defer',
      ...(turnIds !== undefined ? { turnOwnerMessageIds: () => turnIds } : {}),
    });

  const steerTool = (turnIds?: readonly string[]) =>
    testCoordinatorMcpTool(s, 'message_task', {
      threadId,
      projectId,
      sessionId: 'coord-sess-defer',
      ...(turnIds !== undefined ? { turnOwnerMessageIds: () => turnIds } : {}),
    });

  const workerSessions = () =>
    s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.teamId, s.team.id))
      .all()
      .filter((row) => row.kind === 'worker');

  return {
    s,
    runnerA,
    projectId,
    threadId,
    dispatchedEvents,
    insertMsg,
    insertAttachment,
    dispatchTool,
    steerTool,
    workerSessions,
  };
}

describe('dispatch_task memory-low auto-defer, Up next update/append, ownerMessageIds, and recovery resume', () => {
  test('dispatch_task auto-downgrades new and existing Up next tasks on runner_memory_low with full state preserved', async () => {
    const h = createHarness();
    setRunnerMemory(h.s, h.runnerA, 512);

    const attToken = h.insertAttachment('att-mem-1', 'mock.png');
    h.insertMsg('msg-mem-hist', {
      text: `Earlier owner spec with screenshot\n${attToken}`,
    });
    h.insertMsg('msg-mem-now', {
      text: 'Build the billing CSV export page',
    });

    const publishedTodoIds: string[] = [];
    disposables.push(
      h.s.hub.subscribe(h.s.team.id, {
        send: async (ev) => {
          const frame = ev as { type?: string; doc?: { id?: string } };
          if (frame.type === 'todo' && typeof frame.doc?.id === 'string') {
            publishedTodoIds.push(frame.doc.id);
          }
        },
      }),
    );

    const first = (await h.dispatchTool(['msg-mem-now']).invoke({
      title: 'Billing CSV export',
      targetPaths: ['apps/server/src/routes/billing.ts'],
      machineId: h.runnerA,
      accountId: 'acct-pinned-1',
      ownerMessageIds: ['msg-mem-hist'],
    })) as Record<string, unknown>;

    expect(first).toMatchObject({
      ok: true,
      started: false,
      deferred: true,
      reason: DISPATCH_REJECT_CODES.runnerMemoryLow,
      autoStartOnMemoryRecovery: true,
    });
    expect(typeof first.todoId).toBe('string');
    const todoId = first.todoId as string;
    expect(h.workerSessions()).toHaveLength(0);
    expect(publishedTodoIds).toContain(todoId);

    const savedRow = h.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(savedRow).toMatchObject({
      phase: 'todo',
      latestBuildId: null,
      projectId: h.projectId,
      title: 'Billing CSV export',
    });
    expect(savedRow?.spec).toContain('Earlier owner spec with screenshot');
    expect(savedRow?.spec).toContain('Build the billing CSV export page');
    expect(savedRow?.spec).toContain('apps/server/src/routes/billing.ts');
    expect(savedRow?.userSpecAttachmentIds).toContain('att-mem-1');
    expect(savedRow?.routeOverride).toMatchObject({
      machineId: h.runnerA,
      deferredStart: {
        reason: 'runner_memory_low',
        threadId: h.threadId,
        accountId: 'acct-pinned-1',
      },
    });

    // Dispatching the existing unstarted Up next todo while memory is still low updates it in place.
    h.insertMsg('msg-mem-extra', { text: 'Also add UTF-8 BOM for Excel.' });
    const second = (await h.dispatchTool(['msg-mem-extra']).invoke({
      taskId: todoId,
      targetPaths: ['apps/server/src/routes/billing-csv.ts'],
      machineId: h.runnerA,
    })) as Record<string, unknown>;

    expect(second).toMatchObject({
      ok: true,
      started: false,
      deferred: true,
      reason: DISPATCH_REJECT_CODES.runnerMemoryLow,
      autoStartOnMemoryRecovery: true,
      todoId,
    });
    const allTodos = h.s.db.select().from(todoTable).where(eq(todoTable.teamId, h.s.team.id)).all();
    expect(allTodos).toHaveLength(1);
    const updatedRow = allTodos[0]!;
    expect(updatedRow.spec).toContain('Build the billing CSV export page');
    expect(updatedRow.spec).toContain('Also add UTF-8 BOM for Excel.');
    expect(updatedRow.spec).toContain('apps/server/src/routes/billing-csv.ts');
    expect(updatedRow.routeOverride?.deferredStart?.reason).toBe('runner_memory_low');
    expect(h.workerSessions()).toHaveLength(0);
  });

  test('dispatch_task(todoId, start: false) updates unstarted Up next todo without starting and rejects started todos', async () => {
    const h = createHarness();
    h.insertMsg('msg-a1', { text: 'Add dark mode toggle to settings' });
    const created = (await h.dispatchTool(['msg-a1']).invoke({
      title: 'Dark mode toggle',
      start: false,
    })) as { todoId: string; started: boolean };
    expect(created.started).toBe(false);

    // Sibling negative control: Task B must stay completely untouched.
    const sibling = (await h.dispatchTool([]).invoke({
      title: 'Sibling task B',
      prompt: 'Untouched sibling spec',
      start: false,
    })) as { todoId: string };
    const siblingBefore = h.s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, sibling.todoId))
      .get();

    const attToken = h.insertAttachment('att-up-1', 'palette.png');
    h.insertMsg('msg-a2', { text: `Use this palette\n${attToken}` });

    const updated = (await h.dispatchTool([]).invoke({
      taskId: created.todoId,
      start: false,
      ownerMessageIds: ['msg-a2'],
      targetPaths: ['apps/nsh/src/ui/theme.ts'],
      machineId: h.runnerA,
    })) as Record<string, unknown>;

    expect(updated).toMatchObject({
      ok: true,
      started: false,
      updated: true,
      mode: 'up_next_updated',
      todoId: created.todoId,
    });
    expect(h.workerSessions()).toHaveLength(0);

    const rowA = h.s.db.select().from(todoTable).where(eq(todoTable.id, created.todoId)).get();
    expect(rowA?.phase).toBe('todo');
    expect(rowA?.latestBuildId).toBeNull();
    expect(rowA?.spec).toContain('Add dark mode toggle to settings');
    expect(rowA?.spec).toContain('Use this palette');
    expect(rowA?.spec).toContain('apps/nsh/src/ui/theme.ts');
    expect(rowA?.userSpecAttachmentIds).toContain('att-up-1');
    expect(rowA?.routeOverride?.machineId).toBe(h.runnerA);

    const siblingAfter = h.s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, sibling.todoId))
      .get();
    expect(siblingAfter).toEqual(siblingBefore);

    // Now start Task A normally — persists request & clears any deferredStart.
    const started = (await h.dispatchTool([]).invoke({
      taskId: created.todoId,
      targetPaths: ['apps/nsh/test/theme-snapshot.test.tsx'],
    })) as { workerSessionId: string; todoId: string };
    expect(started.todoId).toBe(created.todoId);
    const startedRow = h.s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, created.todoId))
      .get();
    expect(startedRow?.latestBuildId).toBe(started.workerSessionId);
    expect(startedRow?.spec).toContain('apps/nsh/test/theme-snapshot.test.tsx');
    expect(startedRow?.routeOverride?.deferredStart).toBeUndefined();

    // Once started, start: false must reject with 400.
    await expect(
      h.dispatchTool([]).invoke({
        taskId: created.todoId,
        start: false,
        targetPaths: ['apps/nsh/src/ui/theme.ts'],
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('message_task(todoId) appends text and explicit ownerMessageIds (with attachments) to unstarted Up next todo without starting, isolating siblings', async () => {
    const h = createHarness();
    const taskA = (await h.dispatchTool([]).invoke({
      title: 'Export invoices',
      prompt: 'Export invoices to CSV',
      start: false,
    })) as { todoId: string };
    const taskB = (await h.dispatchTool([]).invoke({
      title: 'Audit permissions',
      prompt: 'Audit RBAC policies',
      start: false,
    })) as { todoId: string };
    const taskBBefore = h.s.db.select().from(todoTable).where(eq(todoTable.id, taskB.todoId)).get();

    const attToken = h.insertAttachment('att-steer-up', 'columns.png');
    h.insertMsg('msg-hist-cols', {
      text: `Include tax column as shown\n${attToken}`,
    });
    h.insertMsg('msg-merge-req', {
      text: '做完直接合并',
    });

    const steered = (await h.steerTool(['msg-merge-req']).invoke({
      taskId: taskA.todoId,
      text: 'Preserve existing sort order by invoice date.',
      ownerMessageIds: ['msg-hist-cols'],
      mergeRequestQuote: '做完直接合并',
    })) as Record<string, unknown>;

    expect(steered).toMatchObject({
      ok: true,
      started: false,
      mode: 'up_next_updated',
      todoId: taskA.todoId,
    });
    expect(h.workerSessions()).toHaveLength(0);

    const rowA = h.s.db.select().from(todoTable).where(eq(todoTable.id, taskA.todoId)).get();
    expect(rowA?.phase).toBe('todo');
    expect(rowA?.latestBuildId).toBeNull();
    expect(rowA?.spec).toContain('Export invoices to CSV');
    expect(rowA?.spec).toContain('Include tax column as shown');
    expect(rowA?.spec).toContain('Preserve existing sort order by invoice date.');
    expect(rowA?.userSpecAttachmentIds).toContain('att-steer-up');
    expect(rowA?.mergeRequestMessageId).toBe('msg-merge-req');

    const taskBAfter = h.s.db.select().from(todoTable).where(eq(todoTable.id, taskB.todoId)).get();
    expect(taskBAfter).toEqual(taskBBefore);

    // Archived unstarted todo is still rejected with 409 by message_task.
    h.s.db
      .update(todoTable)
      .set({ archivedAt: nowMs() })
      .where(eq(todoTable.id, taskB.todoId))
      .run();
    await expect(
      h.steerTool([]).invoke({ taskId: taskB.todoId, text: 'Try steering archived' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test('anti-forgery negative controls reject invalid, cross-thread, assistant, synthetic, and agent-sent ownerMessageIds on dispatch_task and unstarted message_task', async () => {
    const h = createHarness();
    const saved = (await h.dispatchTool([]).invoke({
      title: 'Up next target',
      prompt: 'Initial spec',
      start: false,
    })) as { todoId: string };

    const otherThreadId = 'chief-thread-other-anti-forgery';
    h.s.db
      .insert(chiefThread)
      .values({
        id: otherThreadId,
        teamId: h.s.team.id,
        chiefId: 'chief-other',
        userId: h.s.user.id,
        sessionId: 'sess-other-thread',
        sessionOpenedAt: nowMs(),
        title: 'Other',
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();

    h.insertMsg('msg-other-thread', { thread: otherThreadId, text: 'Secret from other thread' });
    h.insertMsg('msg-assistant', { role: 'assistant', origin: null, text: 'Assistant text' });
    h.insertMsg('msg-synthetic', { role: 'user', origin: 'synthetic', text: 'Synthetic wake' });
    h.insertMsg('msg-agent-sent', {
      role: 'user',
      origin: 'user',
      sentByAgent: true,
      text: 'Agent sent row',
    });

    const badIds = [
      'msg-missing',
      'msg-other-thread',
      'msg-assistant',
      'msg-synthetic',
      'msg-agent-sent',
    ];

    for (const badId of badIds) {
      await expect(
        h.dispatchTool([]).invoke({
          title: 'Bad dispatch',
          prompt: 'Should fail',
          start: false,
          ownerMessageIds: [badId],
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        h.steerTool([]).invoke({
          todoId: saved.todoId,
          text: 'Should fail',
          ownerMessageIds: [badId],
        }),
      ).rejects.toMatchObject({ status: 400 });
    }

    await expect(
      h.dispatchTool([]).invoke({
        title: 'Bad type',
        prompt: 'Should fail',
        start: false,
        ownerMessageIds: ['  '],
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('resumeMemoryDeferredTodosForMachine enforces FIFO order, CAS anti-double-start, machineId pin match, stop-on-409, and machine-auth hook', async () => {
    const h = createHarness();
    const runnerB = insertMachine(h.s, { name: 'runner-b' });
    disposables.push(h.s.machineHub.subscribeMachine(h.s.team.id, runnerB, () => {}));

    // Put both runners into critical memory low to defer tasks cleanly.
    setRunnerMemory(h.s, h.runnerA, 400);
    setRunnerMemory(h.s, runnerB, 400);

    const t1 = (await h.dispatchTool([]).invoke({
      title: 'FIFO Task 1',
      prompt: 'First deferred task',
    })) as { todoId: string };
    const t2 = (await h.dispatchTool([]).invoke({
      title: 'FIFO Task 2',
      prompt: 'Second deferred task',
    })) as { todoId: string };
    const tPinnedB = (await h.dispatchTool([]).invoke({
      title: 'Pinned B Task',
      prompt: 'Pinned exclusively to runner B',
      machineId: runnerB,
    })) as { todoId: string };

    // Explicitly stamp requestedAt so FIFO ordering is deterministic (t1 < t2).
    const stampRequestedAt = (todoId: string, requestedAt: number) => {
      const row = h.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
      h.s.db
        .update(todoTable)
        .set({
          routeOverride: {
            ...row.routeOverride,
            deferredStart: {
              ...row.routeOverride!.deferredStart!,
              requestedAt,
            },
          },
        })
        .where(eq(todoTable.id, todoId))
        .run();
    };
    stampRequestedAt(t1.todoId, 1000);
    stampRequestedAt(t2.todoId, 2000);
    stampRequestedAt(tPinnedB.todoId, 500);

    // Recover runnerA only: runnerB stays critically low.
    setRunnerMemory(h.s, h.runnerA, 8192);

    // Concurrent heartbeat calls must never double-start any todo (CAS + in-flight guard).
    const [r1, r2] = await Promise.all([
      resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA),
      resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA),
    ]);
    expect(r1 + r2).toBe(2);

    const row1 = h.s.db.select().from(todoTable).where(eq(todoTable.id, t1.todoId)).get()!;
    const row2 = h.s.db.select().from(todoTable).where(eq(todoTable.id, t2.todoId)).get()!;
    const rowB = h.s.db.select().from(todoTable).where(eq(todoTable.id, tPinnedB.todoId)).get()!;

    expect(row1.phase).toBe('building');
    expect(row1.latestBuildId).not.toBeNull();
    expect(row1.routeOverride?.deferredStart).toBeUndefined();

    expect(row2.phase).toBe('building');
    expect(row2.latestBuildId).not.toBeNull();
    expect(row2.routeOverride?.deferredStart).toBeUndefined();

    // Verify FIFO order via worker open events sent to runnerA.
    const openedTitles = h.dispatchedEvents
      .filter((entry) => entry.event.type === 'oar.worker')
      .map((entry) => {
        const sid = entry.event.sessionId as string;
        return oarStreamStoreOf(h.s.ctx).readSessionMetadata(sid)?.prompt ?? '';
      });
    expect(openedTitles).toHaveLength(2);
    expect(openedTitles[0]).toContain('First deferred task');
    expect(openedTitles[1]).toContain('Second deferred task');

    // Sibling pinned to runnerB MUST NOT have been started by runnerA!
    expect(rowB.phase).toBe('todo');
    expect(rowB.latestBuildId).toBeNull();
    expect(rowB.routeOverride?.deferredStart?.reason).toBe('runner_memory_low');

    // Now test stop-on-first-new-409: create 2 more deferred tasks on runnerB, recover runnerB,
    // and drop runnerB memory back to critical right when the first worker opens!
    const t3 = (await h.dispatchTool([]).invoke({
      title: 'Stop409 Task 3',
      prompt: 'Third task pinned B',
      machineId: runnerB,
    })) as { todoId: string };
    stampRequestedAt(t3.todoId, 3000);

    let opensOnB = 0;
    disposables.push(
      h.s.machineHub.subscribeMachine(h.s.team.id, runnerB, (ev) => {
        if ((ev as { type?: string }).type === 'oar.worker') {
          opensOnB += 1;
          if (opensOnB === 1) {
            setRunnerMemory(h.s, runnerB, 300);
          }
        }
      }),
    );

    setRunnerMemory(h.s, runnerB, 8192);
    // Drive through resumeAndPublishQueuedWorkers (with 0 parked_offline sessions) to verify no early return!
    resumeAndPublishQueuedWorkers(h.s.ctx, h.s.team.id, runnerB);
    await vi.waitFor(() => {
      const current = h.s.db
        .select({ phase: todoTable.phase })
        .from(todoTable)
        .where(eq(todoTable.id, tPinnedB.todoId))
        .get();
      expect(current?.phase).toBe('building');
    });

    const rowBAfter = h.s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, tPinnedB.todoId))
      .get()!;
    const row3After = h.s.db.select().from(todoTable).where(eq(todoTable.id, t3.todoId)).get()!;
    expect(rowBAfter.phase).toBe('building');
    expect(rowBAfter.latestBuildId).not.toBeNull();
    expect(rowBAfter.routeOverride?.deferredStart).toBeUndefined();

    // Task 3 stopped on new 409 runner_memory_low and stayed queued in Up next!
    expect(row3After.phase).toBe('todo');
    expect(row3After.latestBuildId).toBeNull();
    expect(row3After.routeOverride?.deferredStart?.reason).toBe('runner_memory_low');
  });

  test('search_history returns message id usable in dispatch_task and message_task ownerMessageIds', async () => {
    const h = createHarness();
    h.insertMsg('msg-discoverable-42', {
      text: 'Remember the quarterly ledger export must include currency codes.',
    });

    const found = searchCoordinatorHistory(h.s.db, {
      teamId: h.s.team.id,
      threadId: h.threadId,
      query: 'quarterly ledger',
    });
    expect(found.hits.length).toBeGreaterThan(0);
    const hitId = found.hits[0]?.id;
    expect(hitId).toBe('msg-discoverable-42');

    const saved = (await h.dispatchTool([]).invoke({
      title: 'Ledger export',
      start: false,
      ownerMessageIds: [hitId!],
    })) as { todoId: string; started: boolean };
    expect(saved.started).toBe(false);
    const row = h.s.db.select().from(todoTable).where(eq(todoTable.id, saved.todoId)).get();
    expect(row?.spec).toContain('currency codes');
  });

  test('deterministic seeded fast-check interleaving preserves single-worker, deferred-clear, and sibling isolation invariants', async () => {
    type Action =
      | { kind: 'defer_dispatch'; target: 'A' | 'B'; tag: string }
      | { kind: 'append_dispatch_false'; target: 'A' | 'B'; tag: string }
      | { kind: 'append_steer'; target: 'A' | 'B'; tag: string }
      | { kind: 'mem_toggle'; low: boolean }
      | { kind: 'heartbeat_resume'; concurrent: boolean }
      | { kind: 'manual_start'; target: 'A' | 'B' };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant('defer_dispatch' as const),
        target: fc.constantFrom('A' as const, 'B' as const),
        tag: fc.stringMatching(/^[a-z0-9]{4}$/),
      }),
      fc.record({
        kind: fc.constant('append_dispatch_false' as const),
        target: fc.constantFrom('A' as const, 'B' as const),
        tag: fc.stringMatching(/^[a-z0-9]{4}$/),
      }),
      fc.record({
        kind: fc.constant('append_steer' as const),
        target: fc.constantFrom('A' as const, 'B' as const),
        tag: fc.stringMatching(/^[a-z0-9]{4}$/),
      }),
      fc.record({
        kind: fc.constant('mem_toggle' as const),
        low: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('heartbeat_resume' as const),
        concurrent: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant('manual_start' as const),
        target: fc.constantFrom('A' as const, 'B' as const),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 5, maxLength: 14 }), async (actions) => {
        const h = createHarness();
        const ids: Record<'A' | 'B', string | null> = { A: null, B: null };
        const expectedTags: Record<'A' | 'B', string[]> = { A: [], B: [] };
        let memLow = true;
        setRunnerMemory(h.s, h.runnerA, 400);
        let stepSeq = 0;

        for (const act of actions) {
          stepSeq += 1;
          if (act.kind === 'mem_toggle') {
            memLow = act.low;
            setRunnerMemory(h.s, h.runnerA, memLow ? 400 : 8192);
          } else if (act.kind === 'defer_dispatch') {
            const marker = `M-${act.target}-${stepSeq}-${act.tag}`;
            const existingId = ids[act.target];
            const existingRow =
              existingId !== null
                ? h.s.db.select().from(todoTable).where(eq(todoTable.id, existingId)).get()
                : undefined;
            if (existingRow === undefined) {
              const res = (await h.dispatchTool([]).invoke({
                title: `Task ${act.target}`,
                prompt: `Goal ${marker}`,
                clientMessageId: `cm-${stepSeq}`,
              })) as { todoId: string; started?: boolean };
              ids[act.target] = res.todoId;
              expectedTags[act.target].push(marker);
            } else if (existingRow.latestBuildId === null && existingRow.phase === 'todo') {
              await h.dispatchTool([]).invoke({
                taskId: existingRow.id,
                targetPaths: [`src/update-${marker}.ts`],
                clientMessageId: `cm-${stepSeq}`,
              });
              expectedTags[act.target].push(marker);
            }
          } else if (act.kind === 'append_dispatch_false') {
            const marker = `F-${act.target}-${stepSeq}-${act.tag}`;
            const existingId = ids[act.target];
            const existingRow =
              existingId !== null
                ? h.s.db.select().from(todoTable).where(eq(todoTable.id, existingId)).get()
                : undefined;
            if (existingRow === undefined) {
              const res = (await h.dispatchTool([]).invoke({
                title: `Task ${act.target}`,
                prompt: `Record ${marker}`,
                start: false,
              })) as { todoId: string };
              ids[act.target] = res.todoId;
              expectedTags[act.target].push(marker);
            } else if (existingRow.latestBuildId === null && existingRow.phase === 'todo') {
              await h.dispatchTool([]).invoke({
                taskId: existingRow.id,
                targetPaths: [`src/append-${marker}.ts`],
                start: false,
              });
              expectedTags[act.target].push(marker);
            } else {
              await expect(
                h.dispatchTool([]).invoke({
                  taskId: existingRow.id,
                  targetPaths: [`src/reject-${marker}.ts`],
                  start: false,
                }),
              ).rejects.toMatchObject({ status: 400 });
            }
          } else if (act.kind === 'append_steer') {
            const marker = `S-${act.target}-${stepSeq}-${act.tag}`;
            const existingId = ids[act.target];
            const existingRow =
              existingId !== null
                ? h.s.db.select().from(todoTable).where(eq(todoTable.id, existingId)).get()
                : undefined;
            if (
              existingRow !== undefined &&
              existingRow.latestBuildId === null &&
              existingRow.phase === 'todo'
            ) {
              await h.steerTool([]).invoke({
                taskId: existingRow.id,
                text: `Steer ${marker}`,
              });
              expectedTags[act.target].push(marker);
            }
          } else if (act.kind === 'heartbeat_resume') {
            if (act.concurrent) {
              await Promise.all([
                resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA),
                resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA),
              ]);
            } else {
              await resumeMemoryDeferredTodosForMachine(h.s.ctx, h.s.team.id, h.runnerA);
            }
          } else if (act.kind === 'manual_start') {
            const existingId = ids[act.target];
            const existingRow =
              existingId !== null
                ? h.s.db.select().from(todoTable).where(eq(todoTable.id, existingId)).get()
                : undefined;
            if (
              existingRow !== undefined &&
              existingRow.latestBuildId === null &&
              existingRow.phase === 'todo'
            ) {
              await h.dispatchTool([]).invoke({
                taskId: existingRow.id,
                clientMessageId: `cm-start-${stepSeq}`,
              });
            }
          }

          // Check invariants after EVERY step.
          const allWorkers = h.workerSessions();
          const todos = (['A', 'B'] as const)
            .map((k) => ({
              key: k,
              row:
                ids[k] !== null
                  ? h.s.db.select().from(todoTable).where(eq(todoTable.id, ids[k]!)).get()
                  : undefined,
            }))
            .filter((entry) => entry.row !== undefined);

          const startedCount = todos.filter((entry) => entry.row!.latestBuildId !== null).length;
          // Invariant 1: No duplicate/orphan workers — total workers equals started todos.
          expect(allWorkers).toHaveLength(startedCount);

          for (const { key, row } of todos) {
            const otherKey = key === 'A' ? 'B' : 'A';
            if (row!.phase === 'todo') {
              // Invariant 2: Unstarted Up next todo never owns a worker session.
              expect(row!.latestBuildId).toBeNull();
            } else {
              // Invariant 3: Started todo clears deferredStart.
              expect(row!.latestBuildId).not.toBeNull();
              expect(row!.routeOverride?.deferredStart).toBeUndefined();
            }
            // Invariant 4: Every appended marker is present and never leaks across siblings.
            for (const tag of expectedTags[key]) {
              expect(row!.spec).toContain(tag);
            }
            for (const otherTag of expectedTags[otherKey]) {
              expect(row!.spec).not.toContain(otherTag);
            }
          }
        }
      }),
      { seed: 20261230, numRuns: 25 },
    );
  });
});
