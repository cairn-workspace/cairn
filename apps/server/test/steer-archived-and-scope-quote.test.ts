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
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleMessageTask } from '../src/runtime/coordinator/oar-coordinator-mcp-task-control.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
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

describe('dispatch_task scopeQuotes verbatim slicing, attachment binding & anti-clone guard', () => {
  const USER_TEXT = '把订单导出加上 xlsx 格式支持；另外单独写一个浏览器书签整理小工具页。';

  test('scopes two sibling dispatches to their exact verbatim quotes without cross-contamination or turn dedup collapse', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-split';
    seedOwnerTurn(s, threadId, 'msg-scope-split', USER_TEXT);
    const deps = depsOf(s, threadId, ['msg-scope-split'], 'turn-scope-1');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const a = (await handleDispatchTask(deps, runtime, {
      title: '拆单开发任务',
      scopeQuotes: ['把订单导出加上 xlsx 格式支持'],
      projectId: undefined,
    } as Record<string, unknown>)) as Record<string, unknown>;
    const b = (await handleDispatchTask(deps, runtime, {
      title: '拆单开发任务',
      scopeQuotes: ['另外单独写一个浏览器书签整理小工具页'],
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

  test('supports non-contiguous recombination with shared preamble (1.+3. vs 2.+4.)', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-recombine';
    const numberedText = [
      '在设置页里有四个问题：',
      '1. 深色模式下边框太亮',
      '2. 快捷键保存后刷新丢失',
      '3. 深色模式下标题对比度不够',
      '4. 导出配置按钮点完没反馈',
    ].join('\n');
    seedOwnerTurn(s, threadId, 'msg-scope-recombine', numberedText);
    const deps = depsOf(s, threadId, ['msg-scope-recombine'], 'turn-scope-recombine');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const theme = (await handleDispatchTask(deps, runtime, {
      title: '修复设置页深色对比度',
      scopeQuotes: [
        '在设置页里有四个问题：',
        '1. 深色模式下边框太亮',
        '3. 深色模式下标题对比度不够',
      ],
    } as Record<string, unknown>)) as Record<string, unknown>;
    const logic = (await handleDispatchTask(deps, runtime, {
      title: '修复设置页快捷键与导出',
      scopeQuotes: [
        '在设置页里有四个问题：',
        '2. 快捷键保存后刷新丢失',
        '4. 导出配置按钮点完没反馈',
      ],
    } as Record<string, unknown>)) as Record<string, unknown>;

    const themeSpec = String(
      s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, String(theme.todoId)))
        .get()?.spec ?? '',
    );
    const logicSpec = String(
      s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, String(logic.todoId)))
        .get()?.spec ?? '',
    );
    expect(themeSpec).toContain('在设置页里有四个问题：');
    expect(themeSpec).toContain('1. 深色模式下边框太亮');
    expect(themeSpec).toContain('3. 深色模式下标题对比度不够');
    expect(themeSpec).not.toContain('2. 快捷键保存后刷新丢失');
    expect(themeSpec).not.toContain('4. 导出配置按钮点完没反馈');
    expect(logicSpec).toContain('在设置页里有四个问题：');
    expect(logicSpec).toContain('2. 快捷键保存后刷新丢失');
    expect(logicSpec).toContain('4. 导出配置按钮点完没反馈');
    expect(logicSpec).not.toContain('1. 深色模式下边框太亮');
    expect(logicSpec).not.toContain('3. 深色模式下标题对比度不够');
  });

  test('binds attachments strictly to the matched owner message segment when splitting a multi-message batch', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-attach-bind';
    const tok1 = `![feedback.png](attachment:${s.team.id}/att-feedback-1.png)`;
    const tok2 = `![composer.png](attachment:${s.team.id}/att-composer-2.png)`;
    seedOwnerTurn(s, threadId, 'msg-att-1', `提交反馈界面的问题：\n1. 精简文案\n${tok1}`);
    seedOwnerTurn(s, threadId, 'msg-att-2', `发送后信息还留在输入框里\n${tok2}`);
    const deps = depsOf(s, threadId, ['msg-att-1', 'msg-att-2'], 'turn-scope-att');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const a = (await handleDispatchTask(deps, runtime, {
      title: '精简提交反馈界面',
      scopeQuotes: ['提交反馈界面的问题：\n1. 精简文案'],
    } as Record<string, unknown>)) as Record<string, unknown>;
    const b = (await handleDispatchTask(deps, runtime, {
      title: '修复发送后输入框残留',
      scopeQuotes: ['发送后信息还留在输入框里'],
    } as Record<string, unknown>)) as Record<string, unknown>;

    const specA = String(
      s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, String(a.todoId)))
        .get()?.spec ?? '',
    );
    const specB = String(
      s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, String(b.todoId)))
        .get()?.spec ?? '',
    );
    expect(specA).toContain('att-feedback-1.png');
    expect(specA).not.toContain('att-composer-2.png');
    expect(specB).toContain('att-composer-2.png');
    expect(specB).not.toContain('att-feedback-1.png');
  });

  test('names each picture of the message that went to no task, until it went to one', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-left';
    const token = (name: string) => `![${name}.png](attachment:${s.team.id}/att-${name}-1.png)`;
    const [login, export_, chart] = ['login', 'export', 'chart'].map(token) as [
      string,
      string,
      string,
    ];
    seedOwnerTurn(
      s,
      threadId,
      'msg-left',
      `登录页的按钮偏了\n导出没有反应\n${login}\n${export_}\n${chart}`,
    );
    const deps = depsOf(s, threadId, ['msg-left'], 'turn-left');
    const runtime = createCoordinatorDispatchRuntime(deps);
    const dispatch = async (title: string, scopeQuotes: string[]) =>
      (await handleDispatchTask(deps, runtime, { title, scopeQuotes })) as Record<string, unknown>;

    const first = await dispatch('修复登录按钮', ['登录页的按钮偏了']);
    expect(first.ownerFilesNotSent).toEqual([login, export_, chart]);
    expect(first.ownerFilesNote).toContain('read_attachment');

    const second = (await handleMessageTask(deps, runtime, {
      taskId: String(first.todoId),
      scopeQuotes: [login],
    })) as Record<string, unknown>;
    expect(second.ownerFilesNotSent).toEqual([export_, chart]);

    const third = await dispatch('修复导出', ['导出没有反应', export_, chart]);
    expect(third).not.toHaveProperty('ownerFilesNotSent');
  });

  test('knows a picture by its id or its name, however the rest of its line was copied', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-miscopied';
    const token = (name: string) => `![${name}.png](attachment:${s.team.id}/att-${name}-2.png)`;
    const [login, price, chart] = ['login', 'price', 'chart'].map(token) as [
      string,
      string,
      string,
    ];
    seedOwnerTurn(
      s,
      threadId,
      'msg-miscopied',
      `登录页的按钮偏了。价格页也修一下\n${login}\n${price}\n${chart}`,
    );
    const deps = depsOf(s, threadId, ['msg-miscopied'], 'turn-miscopied');
    const runtime = createCoordinatorDispatchRuntime(deps);
    const dispatch = async (args: Record<string, unknown>) =>
      (await handleDispatchTask(deps, runtime, args)) as Record<string, unknown>;

    const first = await dispatch({
      title: '修复登录按钮',
      scopeQuotes: ['登录页的按钮偏了。', login.replace('.png)', ')')],
    });
    expect(first.ownerFilesNotSent).toEqual([price, chart]);

    const second = await dispatch({
      title: '修复价格页',
      scopeQuotes: [`价格页也修一下\nprice.png`],
      ownerMessageIds: ['msg-miscopied'],
    });
    expect(second.ownerFilesNotSent).toEqual([chart]);

    await expect(dispatch({ title: '别的', scopeQuotes: ['other.png'] })).rejects.toThrow(
      /copied verbatim/,
    );
  });

  test('says nothing about files when the whole message goes to one task', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-whole';
    seedOwnerTurn(
      s,
      threadId,
      'msg-whole',
      `看看这张图\n![a.png](attachment:${s.team.id}/att-whole-1.png)`,
    );
    const deps = depsOf(s, threadId, ['msg-whole'], 'turn-whole');
    const result = (await handleDispatchTask(deps, createCoordinatorDispatchRuntime(deps), {
      title: '查看截图里的问题',
    })) as Record<string, unknown>;
    expect(result).not.toHaveProperty('ownerFilesNotSent');
  });

  test('rejects a 2nd unscoped new dispatch in the same turn to prevent cloning the full prompt', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-anticlone';
    seedOwnerTurn(s, threadId, 'msg-anticlone', USER_TEXT);
    const deps = depsOf(s, threadId, ['msg-anticlone'], 'turn-scope-anticlone');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const first = (await handleDispatchTask(deps, runtime, {
      title: '订单导出支持 xlsx',
    } as Record<string, unknown>)) as Record<string, unknown>;
    expect(first.todoId).toBeTruthy();

    await expect(
      handleDispatchTask(deps, runtime, {
        title: '书签整理工具页',
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuotes/);
  });

  test('supports scopeQuotes alongside sourceTodoId by scoping only the new turn delta appended to inherited requirement', async () => {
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
      scopeQuotes: ['把订单导出加上 xlsx 格式支持'],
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

  test('rejects non-verbatim, empty, or out-of-turn scopeQuotes', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-bad';
    seedOwnerTurn(s, threadId, 'msg-scope-bad', USER_TEXT);

    const depsUser = depsOf(s, threadId, ['msg-scope-bad'], 'turn-scope-3');
    await expect(
      handleDispatchTask(depsUser, createCoordinatorDispatchRuntime(depsUser), {
        title: '空数组',
        scopeQuotes: [],
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuotes/);
    await expect(
      handleDispatchTask(depsUser, createCoordinatorDispatchRuntime(depsUser), {
        title: '改写需求',
        scopeQuotes: ['用户从来没有说过的这句话不属于原文'],
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuotes/);

    const depsWake = depsOf(s, undefined, undefined, 'turn-scope-4');
    await expect(
      handleDispatchTask(depsWake, createCoordinatorDispatchRuntime(depsWake), {
        title: 'wake scope',
        prompt: 'do something',
        scopeQuotes: ['do something'],
      } as Record<string, unknown>),
    ).rejects.toThrow(/scopeQuotes/);

    void buildCoordinatorMcpTools;
  });

  test('dispatchOncePerTurn dedup key distinguishes different scopeQuotes values on same-turn same-title calls', async () => {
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
      scopeQuotes: ['把订单导出加上 xlsx 格式支持'],
    })) as Record<string, unknown>;
    const r2 = (await tool.invoke({
      title: '同名任务',
      scopeQuotes: ['另外单独写一个浏览器书签整理小工具页'],
    })) as Record<string, unknown>;
    expect(r1.todoId).toBeTruthy();
    expect(r2.todoId).toBeTruthy();
    expect(r1.todoId).not.toBe(r2.todoId);
    expect(r2.deduplicated).not.toBe(true);
  });

  test('auto-sorts out-of-order scopeQuotes by original indexOf while keeping original item numbering', async () => {
    const { s } = createRig();
    const threadId = 'chief-scope-sort';
    const numberedText = [
      '在设置页里有四个问题：',
      '1. 深色模式下边框太亮',
      '2. 快捷键保存后刷新丢失',
      '3. 深色模式下标题对比度不够',
      '4. 导出配置按钮点完没反馈',
    ].join('\n');
    seedOwnerTurn(s, threadId, 'msg-scope-sort', numberedText);
    const deps = depsOf(s, threadId, ['msg-scope-sort'], 'turn-scope-sort');
    const runtime = createCoordinatorDispatchRuntime(deps);

    const res = (await handleDispatchTask(deps, runtime, {
      title: '深色模式样式',
      scopeQuotes: [
        '3. 深色模式下标题对比度不够',
        '在设置页里有四个问题：',
        '1. 深色模式下边框太亮',
      ],
    })) as Record<string, unknown>;
    const row = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(res.todoId)))
      .get();
    const spec = String(row?.spec ?? '');
    const iHead = spec.indexOf('在设置页里有四个问题：');
    const i1 = spec.indexOf('1. 深色模式下边框太亮');
    const i3 = spec.indexOf('3. 深色模式下标题对比度不够');
    expect(iHead).toBeGreaterThanOrEqual(0);
    expect(i1).toBeGreaterThan(iHead);
    expect(i3).toBeGreaterThan(i1);
    expect(spec).not.toContain('2. 快捷键保存后刷新丢失');
  });

  test('rejects retired briefing, invalid/prose/attachment targetPaths, and attachment tokens in prompt/message_task', async () => {
    const { s, runnerId } = createRig();
    const threadId = 'chief-scope-struct';
    seedOwnerTurn(s, threadId, 'msg-scope-struct', USER_TEXT);
    const deps = depsOf(s, threadId, ['msg-scope-struct'], 'turn-scope-struct');
    const runtime = createCoordinatorDispatchRuntime(deps);

    await expect(
      handleDispatchTask(deps, runtime, { title: '旧参数', briefing: '复述用户原话' }),
    ).rejects.toThrow(/briefing is retired/i);

    await expect(
      handleDispatchTask(deps, runtime, {
        title: '伪造附件',
        targetPaths: ['attachment:team1/secret.png'],
      }),
    ).rejects.toThrow(/attachment tokens/i);

    await expect(
      handleDispatchTask(deps, runtime, {
        title: '零宽字符绕过',
        targetPaths: ['a\u200bttachment:team1/secret.png'],
      }),
    ).rejects.toThrow(/attachment tokens/i);

    await expect(
      handleDispatchTask(deps, runtime, {
        title: '夹带长句',
        targetPaths: ['请你把用户刚说的四个问题全部修复一遍。'],
      }),
    ).rejects.toThrow(/prose/i);

    await expect(
      handleDispatchTask(deps, runtime, {
        title: 'prompt 夹带附件',
        prompt: '看图 attachment:team1/secret.png',
      }),
    ).rejects.toThrow(/attachment tokens/i);

    const okRes = (await handleDispatchTask(deps, runtime, {
      title: '订单导出',
      targetPaths: ['apps/nsh/src/features/settings/SettingsView.tsx'],
    })) as Record<string, unknown>;
    const okRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(okRes.todoId)))
      .get();
    expect(String(okRow?.spec ?? '')).toContain('[Known paths]');
    expect(String(okRow?.spec ?? '')).toContain(
      '- apps/nsh/src/features/settings/SettingsView.tsx',
    );

    const liveTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-steer-notext',
      sessionId: 'sess-steer-notext',
      title: 'Live task',
      archived: false,
      phase: 'building',
      sessionStatus: 'opening',
    });
    await expect(
      handleMessageTask(deps, runtime, { taskId: liveTodoId, text: '看 attachment:t/x.png' }),
    ).rejects.toThrow(/attachment tokens/i);
    await expect(handleMessageTask(deps, runtime, { taskId: liveTodoId })).rejects.toThrow(
      /already went to task "订单导出"/,
    );
    const steered = (await handleMessageTask(deps, runtime, {
      taskId: liveTodoId,
      scopeQuotes: [USER_TEXT.split('\n')[0]],
    })) as Record<string, unknown>;
    expect(steered.ok).toBe(true);
  });

  test('a whole owner message sent to a running task is not dispatched whole as well', async () => {
    const { s, runnerId } = createRig();
    const threadId = 'chief-scope-steer-first';
    seedOwnerTurn(s, threadId, 'msg-steer-first', USER_TEXT);
    const deps = depsOf(s, threadId, ['msg-steer-first'], 'turn-steer-first');
    const runtime = createCoordinatorDispatchRuntime(deps);
    const liveTodoId = seedSessionAndTodo(s, runnerId, {
      todoId: 'todo-steer-first',
      sessionId: 'sess-steer-first',
      title: 'Live task',
      archived: false,
      phase: 'building',
      sessionStatus: 'opening',
    });
    await handleMessageTask(deps, runtime, { taskId: liveTodoId });
    await expect(handleDispatchTask(deps, runtime, { title: '订单导出' })).rejects.toThrow(
      /scopeQuotes/,
    );
  });
});
