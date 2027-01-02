import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  oarSessionFollowup,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { handleDispatchTask } from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import {
  createCoordinatorDispatchRuntime,
  handleMessageTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-task-control.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function createRig() {
  const s = bootServer({ authToken: 'owner-msg-dedup-tok' });
  disposables.push(() => s.dispose());
  const runnerId = insertMachine(s, { name: 'runner-msg-dedup' });
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(`tok-${runnerId}`) })
    .where(eq(machine.id, runnerId))
    .run();
  const events: Array<Record<string, unknown>> = [];
  const release = s.machineHub.subscribeMachine(s.team.id, runnerId, (event) => {
    events.push(event as Record<string, unknown>);
  });
  disposables.push(release);
  const inputsFor = (sessionId: string) =>
    events.filter((e) => e.type === 'oar.worker.input' && e.sessionId === sessionId);
  return { s, runnerId, events, inputsFor };
}

function seedThread(s: TestServer, threadId: string) {
  const ts = nowMs();
  s.db
    .insert(chief)
    .values({
      id: `chief-${threadId}`,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: ts,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: `chief-${threadId}`,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'main',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    })
    .onConflictDoNothing()
    .run();
}

function seedOwnerMessage(s: TestServer, threadId: string, messageId: string, text: string) {
  seedThread(s, threadId);
  const ts = nowMs();
  s.db
    .insert(chiefMessage)
    .values({
      id: messageId,
      threadId,
      role: 'user',
      origin: 'user',
      content: text,
      createdAt: ts,
    })
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: `input-${messageId}`,
      threadId,
      stepId: `step-${messageId}`,
      kind: 'initial',
      state: 'pending',
      content: text,
      ownerMessageIds: [messageId],
      createdAt: ts,
    })
    .run();
}

function seedTask(
  s: TestServer,
  runnerId: string | null,
  opts: {
    sessionId: string;
    title: string;
    status?: (typeof sessionTable.$inferInsert)['status'];
    phase?: (typeof todoTable.$inferInsert)['phase'];
  },
) {
  const now = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id: opts.sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      status: opts.status ?? 'active',
      machineId: runnerId,
      runEpoch: 1,
      epochCursors: {},
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    })
    .run();
  const t = createTodo(s.svc, {
    teamId: s.team.id,
    projectId: null,
    title: opts.title,
    spec: opts.title,
    createdBy: null,
    ownerId: null,
  });
  s.db
    .update(todoTable)
    .set({
      phase: opts.phase ?? 'building',
      latestBuildId: opts.sessionId,
      phaseAt: now - 4_000,
    })
    .where(eq(todoTable.id, t.id))
    .run();
  return t.id;
}

function makeDeps(
  s: TestServer,
  opts: { threadId?: string; getTurnIds: () => string[]; getTurnId: () => string },
) {
  return {
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-dedup',
    attachmentsDir: s.attachmentsDir,
    ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
    turnOwnerMessageIds: opts.getTurnIds,
    turnId: opts.getTurnId,
  };
}

describe('message_task duplicate-send protection (#9399)', () => {
  test('same-turn repeated MCP message_task calls coalesce to a single worker input while sibling task stays unaffected', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-same-turn';
    seedOwnerMessage(s, threadId, 'msg-dup-1', '请把 hover 范围从输入框改成整行选项');
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-dup-a', title: 'Task A' });
    const taskB = seedTask(s, runnerId, { sessionId: 'sess-dup-b', title: 'Task B' });
    expect(taskB).not.toBe(taskA);
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-dup-1'],
      getTurnId: () => 'turn-dup-1',
    });
    const tools = buildCoordinatorMcpTools(deps);
    const msgTool = tools.find((t) => t.name === 'message_task')!;

    const [r1, r2] = await Promise.all([
      msgTool.invoke({ taskId: taskA }),
      msgTool.invoke({ taskId: taskA }),
    ]);

    expect(r1).toMatchObject({ ok: true });
    expect(r2).toMatchObject({ ok: true });
    expect(inputsFor('sess-dup-a')).toHaveLength(1);
    expect(inputsFor('sess-dup-b')).toHaveLength(0);
    const followupsA = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess-dup-a'))
      .all();
    expect(followupsA).toHaveLength(1);
  });

  test('same-turn taskId then sessionId alias for the same task deduplicates the whole owner message', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-alias';
    seedOwnerMessage(s, threadId, 'msg-alias-1', '顺便修一下按钮间距');
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-alias-a', title: 'Task Alias' });
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-alias-1'],
      getTurnId: () => 'turn-alias-1',
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    const first = (await handleMessageTask(deps, runtime, { taskId: taskA })) as Record<
      string,
      unknown
    >;
    const second = (await handleMessageTask(deps, runtime, {
      sessionId: 'sess-alias-a',
    })) as Record<string, unknown>;

    expect(first.deduplicated).not.toBe(true);
    expect(second.deduplicated).toBe(true);
    expect(inputsFor('sess-alias-a')).toHaveLength(1);
  });

  test('cross-turn re-forward of the exact same owner message ID (including attachment) deduplicates even after attachment grant stripping', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-attach';
    const attToken = `![screenshot-hover.png](attachment:${s.team.id}/att-hover-1.png)`;
    const ownerText = `${attToken}\n还有一点，Hover 只有在输入框里才可用`;
    seedOwnerMessage(s, threadId, 'msg-att-1', ownerText);
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-att-a', title: 'Hover task' });

    // Pre-mark attachment absent on turn 1, then simulate grantWorkerAttachments having recorded it before turn 2.
    let currentTurn = 'turn-att-1';
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-att-1'],
      getTurnId: () => currentTurn,
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    const first = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      ownerMessageIds: ['msg-att-1'],
    })) as Record<string, unknown>;
    expect(first.deduplicated).not.toBe(true);

    // Simulate the attachment already being granted to the session before the retry turn (1 minute later).
    const existingMeta = deps.store.readSessionMetadata('sess-att-a') ?? {};
    deps.store.writeSessionMetadata('sess-att-a', {
      ...existingMeta,
      grantedAttachmentIds: [...(existingMeta.grantedAttachmentIds ?? []), 'att-hover-1'],
    });
    currentTurn = 'turn-att-2';

    const second = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      ownerMessageIds: ['msg-att-1'],
    })) as Record<string, unknown>;
    expect(second.deduplicated).toBe(true);
    expect(inputsFor('sess-att-a')).toHaveLength(1);
    const followups = s.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess-att-a'))
      .all();
    expect(followups).toHaveLength(1);
  });

  test('distinct owner messages with identical words are BOTH delivered (negative control)', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-new-msg';
    seedOwnerMessage(s, threadId, 'msg-same-words-1', '继续');
    seedOwnerMessage(s, threadId, 'msg-same-words-2', '继续');
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-same-words', title: 'Continue task' });

    let activeMsg = 'msg-same-words-1';
    let currentTurn = 'turn-words-1';
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => [activeMsg],
      getTurnId: () => currentTurn,
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    await handleMessageTask(deps, runtime, { taskId: taskA });
    activeMsg = 'msg-same-words-2';
    currentTurn = 'turn-words-2';
    const second = (await handleMessageTask(deps, runtime, { taskId: taskA })) as Record<
      string,
      unknown
    >;

    expect(second.deduplicated).not.toBe(true);
    expect(inputsFor('sess-same-words')).toHaveLength(2);
  });

  test('two different scopeQuotes from the same owner message to the same task are BOTH delivered', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-diff-quotes';
    seedOwnerMessage(
      s,
      threadId,
      'msg-multi-quote',
      '第一条：修复标题对齐。\n第二条：修复页脚对比度。',
    );
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-multi-quote', title: 'UI polish' });
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-multi-quote'],
      getTurnId: () => 'turn-multi-quote',
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    await handleMessageTask(deps, runtime, {
      taskId: taskA,
      scopeQuotes: ['第一条：修复标题对齐。'],
    });
    const second = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      scopeQuotes: ['第二条：修复页脚对比度。'],
    })) as Record<string, unknown>;

    expect(second.deduplicated).not.toBe(true);
    expect(inputsFor('sess-multi-quote')).toHaveLength(2);
  });

  test('Coordinator-only note deduplicates within 2 minutes, delivers to sibling task, and allows resend after window expires', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-note-a', title: 'Note A' });
    const taskB = seedTask(s, runnerId, { sessionId: 'sess-note-b', title: 'Note B' });
    let currentTurn = 'turn-note-1';
    const deps = makeDeps(s, {
      threadId: 'chief-dedup-note',
      getTurnIds: () => [],
      getTurnId: () => currentTurn,
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    const r1 = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      text: 'Check the CI run again.',
    })) as Record<string, unknown>;
    currentTurn = 'turn-note-2';
    const r2 = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      text: 'Check  the  CI run again.',
    })) as Record<string, unknown>;
    const rOtherTask = (await handleMessageTask(deps, runtime, {
      taskId: taskB,
      text: 'Check the CI run again.',
    })) as Record<string, unknown>;

    expect(r1.deduplicated).not.toBe(true);
    expect(r2.deduplicated).toBe(true);
    expect(rOtherTask.deduplicated).not.toBe(true);
    expect(inputsFor('sess-note-a')).toHaveLength(1);
    expect(inputsFor('sess-note-b')).toHaveLength(1);

    // Move the stored followup older than the 2-minute window; next send must go through.
    s.db
      .update(oarSessionFollowup)
      .set({ createdAt: nowMs() - (2 * 60_000 + 5_000) })
      .where(eq(oarSessionFollowup.sessionId, 'sess-note-a'))
      .run();
    currentTurn = 'turn-note-3';
    const rAfterWindow = (await handleMessageTask(deps, runtime, {
      taskId: taskA,
      text: 'Check the CI run again.',
    })) as Record<string, unknown>;
    expect(rAfterWindow.deduplicated).not.toBe(true);
    expect(inputsFor('sess-note-a')).toHaveLength(2);
  });

  test('explicit clientMessageId controls idempotency directly without content-window suppression', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const taskA = seedTask(s, runnerId, { sessionId: 'sess-explicit', title: 'Explicit ID' });
    const deps = makeDeps(s, {
      threadId: 'chief-dedup-explicit',
      getTurnIds: () => [],
      getTurnId: () => 'turn-explicit',
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    await handleMessageTask(deps, runtime, {
      taskId: taskA,
      text: 'Ping worker',
      clientMessageId: 'custom-id-1',
    });
    await handleMessageTask(deps, runtime, {
      taskId: taskA,
      text: 'Ping worker',
      clientMessageId: 'custom-id-2',
    });
    expect(inputsFor('sess-explicit')).toHaveLength(2);
  });

  test('same-turn dispatch_task followed by unscoped message_task to the same task deduplicates', async () => {
    const { s, runnerId, inputsFor } = createRig();
    const threadId = 'chief-dedup-dispatch-then-msg';
    seedOwnerMessage(s, threadId, 'msg-dtm-1', '新建任务修好导出按钮');
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-dtm-1'],
      getTurnId: () => 'turn-dtm-1',
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    const dispatched = (await handleDispatchTask(deps, runtime, {
      title: '修复导出按钮',
      machineId: runnerId,
    })) as Record<string, unknown>;
    const taskId = String(dispatched.todoId);
    const sessionId = String(dispatched.workerSessionId);

    const second = (await handleMessageTask(deps, runtime, { taskId })) as Record<string, unknown>;
    expect(second.deduplicated).toBe(true);
    expect(inputsFor(sessionId)).toHaveLength(0);
  });

  test('parked_offline session deduplicates repeated cross-turn owner message forwards', async () => {
    const { s } = createRig();
    const threadId = 'chief-dedup-parked';
    seedOwnerMessage(s, threadId, 'msg-parked-1', '离线时补充的要求');
    const taskA = seedTask(s, null, {
      sessionId: 'sess-parked-a',
      title: 'Parked task',
      status: 'parked_offline',
      phase: 'queued',
    });
    let currentTurn = 'turn-parked-1';
    const deps = makeDeps(s, {
      threadId,
      getTurnIds: () => ['msg-parked-1'],
      getTurnId: () => currentTurn,
    });
    const runtime = createCoordinatorDispatchRuntime(deps);

    const first = (await handleMessageTask(deps, runtime, { taskId: taskA })) as Record<
      string,
      unknown
    >;
    currentTurn = 'turn-parked-2';
    const second = (await handleMessageTask(deps, runtime, { taskId: taskA })) as Record<
      string,
      unknown
    >;
    expect(first.deduplicated).not.toBe(true);
    expect(second.deduplicated).toBe(true);
    const userRecords = deps.store
      .readAll('sess-parked-a')
      .filter((record) => record.kind === 'user');
    expect(userRecords).toHaveLength(1);
  });
});
