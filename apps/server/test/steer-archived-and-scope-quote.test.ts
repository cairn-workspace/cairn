import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleMessageTask } from '../src/services/coordinator/oar-coordinator-mcp-task-control.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function createRig() {
  const s = bootServer({ authToken: 'owner-steer-scope-tok' });
  disposables.push(() => s.dispose());
  const runnerId = insertMachine(s, { name: 'runner-steer-scope' });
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
  return { s, runnerId, events };
}

function depsOf(s: TestServer, threadId?: string, ownerMessageIds?: string[], turnId?: string) {
  return {
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-steer-scope',
    attachmentsDir: s.attachmentsDir,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(ownerMessageIds !== undefined ? { turnOwnerMessageIds: () => ownerMessageIds } : {}),
    ...(turnId !== undefined ? { turnId: () => turnId } : {}),
  };
}

function seedSessionAndTodo(
  s: TestServer,
  runnerId: string,
  opts: {
    todoId: string;
    sessionId: string;
    title: string;
    archived: boolean;
    phase: (typeof todoTable.$inferInsert)['phase'];
    sessionStatus: (typeof sessionTable.$inferInsert)['status'];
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
      status: opts.sessionStatus,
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
      phase: opts.phase,
      latestBuildId: opts.sessionId,
      archivedAt: opts.archived ? now : null,
      phaseAt: now - 4_000,
    })
    .where(eq(todoTable.id, t.id))
    .run();
  return t.id;
}

function seedOwnerTurn(s: TestServer, threadId: string, messageId: string, text: string) {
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
  s.db
    .insert(chiefMessage)
    .values({
      id: messageId,
      threadId,
      role: 'user',
      origin: 'user',
      content: { kind: 'text', text },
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

describe('message_task archived boundary and session/todo consistency', () => {
  test('rejects steering an archived todo without mutating its phase or emitting worker input, while non-archived sibling still steers', async () => {
    const { s, runnerId, events } = createRig();
    const archTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-arch-sib',
      sessionId: 'sess-arch-sib',
      title: 'Archived order export',
      archived: true,
      phase: 'done',
      sessionStatus: 'completed',
    });
    const liveTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-live-sib',
      sessionId: 'sess-live-sib',
      title: 'Live order export',
      archived: false,
      phase: 'building',
      sessionStatus: 'active',
    });
    const deps = depsOf(s, 'chief-steer-sib');
    const runtime = createCoordinatorDispatchRuntime(deps);

    await expect(
      handleMessageTask(deps, runtime, { taskId: archTodoId, text: 'add xlsx support' }),
    ).rejects.toThrow(/archived|sourceTaskId/i);

    const afterArch = s.db.select().from(todoTable).where(eq(todoTable.id, archTodoId)).get();
    expect(afterArch?.archivedAt).not.toBeNull();
    expect(afterArch?.phase).toBe('done');
    const archInputs = events.filter(
      (e) => e.type === 'oar.worker.input' && e.sessionId === 'sess-arch-sib',
    );
    expect(archInputs).toHaveLength(0);

    // Sibling negative control: non-archived running todo still receives live steer.
    const liveRes = (await handleMessageTask(deps, runtime, {
      taskId: liveTodoId,
      text: 'also cover csv fallback',
    })) as { ok: boolean; mode: string };
    expect(liveRes.ok).toBe(true);
    const liveInputs = events.filter(
      (e) => e.type === 'oar.worker.input' && e.sessionId === 'sess-live-sib',
    );
    expect(liveInputs.length).toBeGreaterThan(0);
  });

  test('rejects steering by sessionId of an archived todo and rejects mismatched todoId + sessionId pairs', async () => {
    const { s, runnerId, events } = createRig();
    const archTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-arch-sid',
      sessionId: 'sess-arch-sid',
      title: 'Archived A',
      archived: true,
      phase: 'done',
      sessionStatus: 'completed',
    });
    const otherTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-live-sid',
      sessionId: 'sess-live-sid',
      title: 'Live B',
      archived: false,
      phase: 'building',
      sessionStatus: 'active',
    });
    const deps = depsOf(s, 'chief-steer-sid');
    const runtime = createCoordinatorDispatchRuntime(deps);

    await expect(
      handleMessageTask(deps, runtime, { sessionId: 'sess-arch-sid', text: 'resume archived' }),
    ).rejects.toThrow(/archived|sourceTodoId/i);

    await expect(
      handleMessageTask(deps, runtime, {
        taskId: otherTodoId,
        sessionId: 'sess-arch-sid',
        text: 'mismatched pair',
      }),
    ).rejects.toThrow(/same task|mismatch|do not match|does not belong/i);

    const aRow = s.db.select().from(todoTable).where(eq(todoTable.id, archTodoId)).get();
    const bRow = s.db.select().from(todoTable).where(eq(todoTable.id, otherTodoId)).get();
    expect(aRow?.archivedAt).not.toBeNull();
    expect(aRow?.phase).toBe('done');
    expect(bRow?.phase).toBe('building');
    expect(events.filter((e) => e.type === 'oar.worker.input')).toHaveLength(0);
  });
});

describe('dispatch_task scopeQuote verbatim intent scoping', () => {
  const USER_TEXT = '把订单导出加上 xlsx 格式支持；另外单独写一个浏览器书签整理小工具页。';

  test('scopes two sibling dispatches to their exact verbatim quotes without cross-contamination or turn dedup collapse', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-split';
    seedOwnerTurn(s, threadId, 'msg-scope-split', USER_TEXT);
    const deps = depsOf(s, threadId, ['msg-scope-split'], 'turn-scope-1');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const a = (await handleDispatchTask(deps, runtime, {
      title: '拆单开发任务',
      scopeQuote: '把订单导出加上 xlsx 格式支持',
      projectId: undefined,
    } as Record<string, unknown>)) as Record<string, unknown>;
    const b = (await handleDispatchTask(deps, runtime, {
      title: '拆单开发任务',
      scopeQuote: '另外单独写一个浏览器书签整理小工具页',
      projectId: undefined,
    } as Record<string, unknown>)) as Record<string, unknown>;

    expect(a.deduplicated).not.toBe(true);
    expect(b.deduplicated).not.toBe(true);
    expect(a.todoId).not.toBe(b.todoId);

    const rowA = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(a.todoId)))
      .get();
    const rowB = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(b.todoId)))
      .get();
    const specA = String(rowA?.spec ?? '');
    const specB = String(rowB?.spec ?? '');

    expect(specA).toContain('xlsx');
    expect(specA).not.toContain('书签');
    expect(specB).toContain('书签');
    expect(specB).not.toContain('xlsx');
  });

  test('supports scopeQuote alongside sourceTodoId by scoping only the new turn delta appended to inherited requirement', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-lineage';
    seedOwnerTurn(s, threadId, 'msg-scope-lineage', USER_TEXT);
    const prior = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: null,
      title: '订单导出 CSV',
      spec: '订单导出支持 CSV 格式兼容',
      createdBy: null,
      ownerId: null,
    });
    s.db
      .update(todoTable)
      .set({ archivedAt: nowMs(), phase: 'done' })
      .where(eq(todoTable.id, prior.id))
      .run();

    const deps = depsOf(s, threadId, ['msg-scope-lineage'], 'turn-scope-2');
    const runtime = createCoordinatorDispatchRuntime(deps);
    const res = (await handleDispatchTask(deps, runtime, {
      title: '订单导出新增 xlsx',
      sourceTaskId: prior.id,
      scopeQuote: '把订单导出加上 xlsx 格式支持',
    } as Record<string, unknown>)) as Record<string, unknown>;
    expect(res.todoId).toBeTruthy();
    expect(res.todoId).not.toBe(prior.id);

    const child = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(res.todoId)))
      .get();
    const childSpec = String(child?.spec ?? '');
    expect(childSpec).toContain('CSV');
    expect(childSpec).toContain('xlsx');
    expect(childSpec).not.toContain('书签');
  });

  test('rejects non-verbatim scopeQuote or scopeQuote outside a user chat turn', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-bad';
    seedOwnerTurn(s, threadId, 'msg-scope-bad', USER_TEXT);

    const depsUser = depsOf(s, threadId, ['msg-scope-bad'], 'turn-scope-3');
    await expect(
      handleDispatchTask(depsUser, createCoordinatorDispatchRuntime(depsUser), {
        title: '改写需求',
        scopeQuote: '用户从来没有说过的这句话不属于原文',
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuote/);

    const depsWake = depsOf(s, undefined, undefined, 'turn-scope-4');
    await expect(
      handleDispatchTask(depsWake, createCoordinatorDispatchRuntime(depsWake), {
        title: 'wake scope',
        prompt: 'do something',
        scopeQuote: 'do something',
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuote/);

    void buildCoordinatorMcpTools;
  });

  test('dispatchOncePerTurn dedup key distinguishes different scopeQuote values on same-turn same-title calls', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-dedup-key';
    seedOwnerTurn(s, threadId, 'msg-scope-dedup', USER_TEXT);
    const tools = buildCoordinatorMcpTools({
      ...depsOf(s, threadId, ['msg-scope-dedup'], 'turn-dedup-same'),
      sessionId: 'coord-session-dedup-key',
    });
    const tool = tools.find((t) => t.name === 'dispatch_task')!;
    const r1 = (await tool.invoke({
      title: '同名任务',
      scopeQuote: '把订单导出加上 xlsx 格式支持',
    })) as Record<string, unknown>;
    const r2 = (await tool.invoke({
      title: '同名任务',
      scopeQuote: '另外单独写一个浏览器书签整理小工具页',
    })) as Record<string, unknown>;
    expect(r1.todoId).toBeTruthy();
    expect(r2.todoId).toBeTruthy();
    expect(r1.todoId).not.toBe(r2.todoId);
    expect(r2.deduplicated).not.toBe(true);
  });
});
