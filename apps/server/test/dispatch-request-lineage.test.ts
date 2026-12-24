import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ISSUE_FENCE_OPEN, TASK_BRIEFING_MAX_CHARS, type TaskDecision } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  imConnection,
  machine,
  oarSessionFollowup,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { imChatOfTodo } from '../src/services/im/task-origin.js';
import {
  appendTaskDecisionsOnce,
  mergeCoordinatorBriefings,
} from '../src/services/oar/dispatch-request-lineage.js';
import { handoffOarSession } from '../src/services/oar/oar-session-handoff.js';
import { setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const SECRET = ['sk', 'lineage', '9f8e7d6c5b4a3210'].join('-');

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function createRig(authToken = 'owner-lineage-tok') {
  const s = bootServer({ authToken });
  disposables.push(() => s.dispose());
  const runnerId = insertMachine(s, { name: 'mac-mini-runner' });
  const runnerToken = `tok-${runnerId}`;
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex(runnerToken) })
    .where(eq(machine.id, runnerId))
    .run();
  const events: Array<Record<string, unknown>> = [];
  const release = s.machineHub.subscribeMachine(s.team.id, runnerId, (event) => {
    events.push(event as Record<string, unknown>);
  });
  disposables.push(release);
  return { s, runnerId, runnerToken, events };
}

function seedProject(s: TestServer, id: string, name: string): string {
  s.db
    .insert(projectTable)
    .values({
      id,
      teamId: s.team.id,
      name,
      repoKind: 'local',
      localPath: `/srv/${id}`,
      localMachineId: null,
    })
    .run();
  return id;
}

function seedThread(s: TestServer, threadId: string): void {
  const ts = nowMs();
  const chiefId = `chief-${threadId}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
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
      chiefId,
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

function seedOwnerTurn(
  s: TestServer,
  threadId: string,
  messageId: string,
  text: string,
  at = nowMs(),
  opts: { state?: 'pending' | 'consumed'; content?: string; stepId?: string } = {},
): void {
  s.db
    .insert(chiefMessage)
    .values({
      id: messageId,
      threadId,
      role: 'user',
      origin: 'user',
      content: { kind: 'text', text },
      createdAt: at,
    })
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: `input-${messageId}`,
      threadId,
      stepId: opts.stepId ?? `step-${messageId}`,
      kind: 'initial',
      state: opts.state ?? 'pending',
      ...(opts.state === 'consumed' ? { entryId: `entry-${messageId}` } : {}),
      content: opts.content ?? text,
      ownerMessageIds: [messageId],
      createdAt: at,
    })
    .run();
}

function seedImageAttachment(s: TestServer, id: string, fileName = 'shot.png'): string {
  const storageKey = `${s.team.id}/${id}.png`;
  const abs = join(s.attachmentsDir, storageKey);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, PNG_BYTES);
  s.db
    .insert(attachmentTable)
    .values({
      id,
      teamId: s.team.id,
      createdBy: s.user.id,
      fileName,
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
      storageKey,
      grantId: `grant-${id}`,
      scope: 'message',
      status: 'ready',
      createdAt: nowMs(),
    })
    .run();
  return storageKey;
}

function readWorkerAttachment(
  s: TestServer,
  token: string,
  sessionId: string,
  attachmentId: string,
  runEpoch = 1,
): Promise<Response> {
  return Promise.resolve(
    s.app.request('/api/machine/oar/attachments/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId, runEpoch, attachmentId }),
    }),
  );
}

function dispatchTool(
  s: TestServer,
  opts: {
    threadId?: string;
    turnId?: string;
    turnOwnerMessageIds?: () => readonly string[];
  } = {},
) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-lineage',
    attachmentsDir: s.attachmentsDir,
    ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
    ...(opts.turnId !== undefined ? { turnId: () => opts.turnId ?? null } : {}),
    ...(opts.turnOwnerMessageIds !== undefined
      ? { turnOwnerMessageIds: opts.turnOwnerMessageIds }
      : {}),
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('dispatch_task and handoffOarSession preserve original requirements across lineage', () => {
  test('supersedesTodoId on a "?" turn inherits full original requirement, briefing, decisions, attachments, project, title, and survives A -> B -> C', async () => {
    const { s, runnerId, runnerToken, events } = createRig();
    const projectId = seedProject(s, 'proj-lineage-main', 'cairn-main');
    const threadId = 'chief-lineage-1';
    seedThread(s, threadId);

    const ownerAttKey = seedImageAttachment(s, 'orig-owner-att', 'orig.png');
    const spoofAttKey = seedImageAttachment(s, 'spoof-brief-att', 'spoof.png');
    const originalText = `请在导出页增加 CSV 过滤条件并保持旧链接兼容 ![orig](attachment:${ownerAttKey})`;
    const priorBriefing = 'apps/web/src/export/filter.tsx:18';
    const nextBriefing = `改用 Mac mini 上已成功跑过任务的账号重派；从最新 main 续做，不在原任务上跑 attachment:${spoofAttKey}`;
    const decisions: TaskDecision[] = [
      {
        requestId: 'req-dec-1',
        question: '是否保留旧查询参数？',
        answer: '保留旧查询参数并映射到新过滤条件。',
        by: 'person',
        at: nowMs(),
      },
    ];

    seedOwnerTurn(s, threadId, 'msg-turn-orig', originalText, 1_000);
    const first = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-turn-orig'],
    })({
      title: '导出页增加 CSV 过滤',
      projectId,
      briefing: priorBriefing,
      machineId: runnerId,
    });
    const todoAId = String(first.todoId);
    s.db
      .update(todoTable)
      .set({ phase: 'failed', decisions })
      .where(eq(todoTable.id, todoAId))
      .run();

    seedOwnerTurn(s, threadId, 'msg-turn-q', '？', 2_000);
    const second = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-turn-q'],
    })({
      supersedesTodoId: todoAId,
      briefing: nextBriefing,
      machineId: runnerId,
    });
    const todoBId = String(second.todoId);
    const sessionBId = String(second.workerSessionId);
    const eventB = events.find((event) => event.sessionId === sessionBId);
    const promptB = String(eventB?.prompt ?? '');

    expect(promptB).toContain(originalText);
    expect(promptB).not.toContain('> ？');
    expect(promptB).toContain(priorBriefing);
    expect(promptB).toContain('改用 Mac mini 上已成功跑过任务的账号重派');
    expect(promptB).toContain('[cairn task decisions:');
    expect(promptB).toContain('保留旧查询参数并映射到新过滤条件。');
    expect((await readWorkerAttachment(s, runnerToken, sessionBId, 'orig-owner-att')).status).toBe(
      200,
    );
    expect((await readWorkerAttachment(s, runnerToken, sessionBId, 'spoof-brief-att')).status).toBe(
      403,
    );

    const rowA = s.db.select().from(todoTable).where(eq(todoTable.id, todoAId)).get();
    const rowB = s.db.select().from(todoTable).where(eq(todoTable.id, todoBId)).get();
    expect(rowA?.supersededBy).toBe(todoBId);
    expect(rowB).toMatchObject({
      projectId,
      title: '导出页增加 CSV 过滤',
      sourceTodo: todoAId,
    });
    expect(rowB?.decisions).toEqual(decisions);

    s.db.update(todoTable).set({ phase: 'failed' }).where(eq(todoTable.id, todoBId)).run();
    const thirdBriefing = '第三次重派补一条新线索：检查导出路由超时设置';
    const third = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-turn-q'],
    })({
      supersedesTodoId: todoBId,
      briefing: thirdBriefing,
      machineId: runnerId,
    });
    const todoCId = String(third.todoId);
    const promptC = String(
      events.find((event) => event.sessionId === String(third.workerSessionId))?.prompt ?? '',
    );
    expect(countOccurrences(promptC, originalText)).toBe(1);
    expect(countOccurrences(promptC, priorBriefing)).toBe(1);
    expect(countOccurrences(promptC, '改用 Mac mini 上已成功跑过任务的账号重派')).toBe(1);
    expect(countOccurrences(promptC, thirdBriefing)).toBe(1);
    expect(countOccurrences(promptC, '保留旧查询参数并映射到新过滤条件。')).toBe(1);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoBId)).get()?.supersededBy).toBe(
      todoCId,
    );
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoCId)).get()?.sourceTodo).toBe(
      todoBId,
    );
  });

  test('sourceTodoId from a queued parent inherits original requirement and briefing, appends substantive addendum, and allows child completion', async () => {
    const { s, runnerId, runnerToken, events } = createRig();
    const projectId = seedProject(s, 'proj-split', 'cairn-split');
    const threadId = 'chief-split-1';
    seedThread(s, threadId);

    const parentAttKey = seedImageAttachment(s, 'split-parent-att', 'parent.png');
    const childAttKey = seedImageAttachment(s, 'split-child-att', 'child.png');
    const parentText = `重构通知偏好设置页 ![parent](attachment:${parentAttKey})`;
    const parentBriefing = 'apps/web/src/settings/notifications.tsx:10';
    seedOwnerTurn(s, threadId, 'msg-split-parent', parentText, 1_000);

    const parent = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-split-parent'],
    })({
      title: '通知偏好设置页重构',
      projectId,
      briefing: parentBriefing,
      start: false,
    });
    const parentId = String(parent.todoId);
    s.db.update(todoTable).set({ phase: 'queued' }).where(eq(todoTable.id, parentId)).run();

    const addendum = `顺便把移动端开关间距也调宽 ![child](attachment:${childAttKey})`;
    seedOwnerTurn(s, threadId, 'msg-split-child', addendum, 2_000);
    const child = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-split-child'],
    })({
      sourceTodoId: parentId,
      machineId: runnerId,
    });
    const childId = String(child.todoId);
    const childSessionId = String(child.workerSessionId);
    const childPrompt = String(
      events.find((event) => event.sessionId === childSessionId)?.prompt ?? '',
    );

    expect(childPrompt).toContain(parentText);
    expect(childPrompt).toContain(parentBriefing);
    expect(childPrompt).toContain(addendum);
    expect(
      (await readWorkerAttachment(s, runnerToken, childSessionId, 'split-parent-att')).status,
    ).toBe(200);
    expect(
      (await readWorkerAttachment(s, runnerToken, childSessionId, 'split-child-att')).status,
    ).toBe(200);

    const childRow = s.db.select().from(todoTable).where(eq(todoTable.id, childId)).get();
    const parentRow = s.db.select().from(todoTable).where(eq(todoTable.id, parentId)).get();
    expect(childRow?.sourceTodo).toBe(parentId);
    expect(parentRow?.supersededBy).toBeNull();

    s.db.update(todoTable).set({ phase: 'building' }).where(eq(todoTable.id, childId)).run();
    expect(() => setTodoPhase(s.svc, childId, 'done')).not.toThrow();
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, childId)).get()?.phase).toBe(
      'done',
    );
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, parentId)).get()?.phase).toBe(
      'queued',
    );
  });

  test('parallel handoffs with different sourceTodoId and identical briefing in one turn create two tasks', async () => {
    const { s, runnerId, events } = createRig();
    const projectId = seedProject(s, 'proj-parallel', 'cairn-parallel');
    const threadId = 'chief-parallel-1';
    seedThread(s, threadId);

    seedOwnerTurn(s, threadId, 'msg-pa', '任务甲：修复日历时区偏移', 1_000);
    const a = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-pa'],
    })({ title: '任务甲', projectId, machineId: runnerId });

    seedOwnerTurn(s, threadId, 'msg-pb', '任务乙：修复周报金额千分位', 1_500);
    const b = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-pb'],
    })({ title: '任务乙', projectId, machineId: runnerId });

    seedOwnerTurn(s, threadId, 'msg-pq', '？', 2_000);
    const handoff = dispatchTool(s, {
      threadId,
      turnId: 'turn-parallel-handoff',
      turnOwnerMessageIds: () => ['msg-pq'],
    });
    const sharedBriefing = '从最新 main 续做，改走 Mac mini。';
    const [handoffA, handoffB] = await Promise.all([
      handoff({ sourceTodoId: a.todoId, briefing: sharedBriefing, machineId: runnerId }),
      handoff({ sourceTodoId: b.todoId, briefing: sharedBriefing, machineId: runnerId }),
    ]);

    expect(handoffA.todoId).not.toBe(handoffB.todoId);
    expect(handoffA.workerSessionId).not.toBe(handoffB.workerSessionId);
    const promptA = String(
      events.find((event) => event.sessionId === String(handoffA.workerSessionId))?.prompt ?? '',
    );
    const promptB = String(
      events.find((event) => event.sessionId === String(handoffB.workerSessionId))?.prompt ?? '',
    );
    expect(promptA).toContain('任务甲：修复日历时区偏移');
    expect(promptB).toContain('任务乙：修复周报金额千分位');
  });

  test('in-place todoId dispatch during "?" and substantive user turns keeps the original requirement', async () => {
    const { s, runnerId, events } = createRig();
    const projectId = seedProject(s, 'proj-inplace', 'cairn-inplace');
    const threadId = 'chief-inplace-1';
    seedThread(s, threadId);

    const saved = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => [],
    })({
      title: '稍后启动的报表任务',
      prompt: '生成季度活跃度对比表并附 CSV。',
      projectId,
      start: false,
    });

    seedOwnerTurn(s, threadId, 'msg-inplace-q', '？', 2_000);
    const runQ = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-inplace-q'],
    })({ todoId: saved.todoId, machineId: runnerId });
    const promptQ = String(
      events.find((event) => event.sessionId === String(runQ.workerSessionId))?.prompt ?? '',
    );
    expect(runQ.todoId).toBe(saved.todoId);
    expect(promptQ).toContain('生成季度活跃度对比表并附 CSV。');
    expect(promptQ).not.toContain('> ？');

    seedOwnerTurn(s, threadId, 'msg-inplace-go', '开始吧', 3_000);
    const runGo = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-inplace-go'],
    })({ todoId: saved.todoId, machineId: runnerId });
    const promptGo = String(
      events.find((event) => event.sessionId === String(runGo.workerSessionId))?.prompt ?? '',
    );
    expect(runGo.todoId).toBe(saved.todoId);
    expect(promptGo).toContain('生成季度活跃度对比表并附 CSV。');
    expect(promptGo).toContain('开始吧');
  });

  test('third-party GitHub issue handoff remains fenced and never grants attachments mentioned inside the issue', async () => {
    const { s, runnerId, runnerToken, events } = createRig();
    const projectId = seedProject(s, 'proj-issue', 'cairn-issue');
    const issueAttKey = seedImageAttachment(s, 'issue-spoof-att', 'issue.png');
    const issueTodoId = newRecordId();
    s.db
      .insert(todoTable)
      .values({
        id: issueTodoId,
        teamId: s.team.id,
        projectId,
        title: 'Issue #42',
        spec: `Fix crash on empty input ![x](attachment:${issueAttKey})`,
        phase: 'failed',
        phaseAt: nowMs(),
        seqNum: 42,
        sourceKind: 'github-issue',
        sourceRef: 'github:acme/cairn#42',
        request: null,
      })
      .run();

    const handed = await dispatchTool(s)({
      supersedesTodoId: issueTodoId,
      machineId: runnerId,
    });
    const sessionId = String(handed.workerSessionId);
    const prompt = String(events.find((event) => event.sessionId === sessionId)?.prompt ?? '');
    expect(prompt).toContain(ISSUE_FENCE_OPEN);
    expect(prompt).toContain('acme/cairn#42');
    expect((await readWorkerAttachment(s, runnerToken, sessionId, 'issue-spoof-att')).status).toBe(
      403,
    );
    const createdRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(handed.todoId)))
      .get();
    expect(createdRow?.request?.segments[0]?.author).toBe('third-party');
  });

  test('non-substantive "?" turn and wake turn with consumed IM message fail closed without lineage or prompt', async () => {
    const { s, runnerId } = createRig();
    const threadId = 'chief-fail-closed';
    seedThread(s, threadId);
    seedOwnerTurn(s, threadId, 'im-wechat-stale-1', '很早以前的微信需求', 1_000, {
      state: 'consumed',
      content: '[wake:im] provenance=im:wechat:conn-1:chat-1\n很早以前的微信需求',
    });
    seedOwnerTurn(s, threadId, 'msg-just-q', '？', 2_000);

    await expect(
      dispatchTool(s, {
        threadId,
        turnOwnerMessageIds: () => ['msg-just-q'],
      })({
        title: '空触发续做',
        briefing: '改用 Mac mini 重派',
        machineId: runnerId,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      dispatchTool(s, {
        threadId,
        turnOwnerMessageIds: () => [],
      })({
        title: '唤醒轮无需求',
        briefing: '改用 Mac mini 重派',
        machineId: runnerId,
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(s.db.select().from(todoTable).all()).toHaveLength(0);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all(),
    ).toHaveLength(0);
  });

  test('conflicting and missing or cross-team lineage parameters are rejected', async () => {
    const { s, runnerId } = createRig();
    const projectId = seedProject(s, 'proj-invalid', 'cairn-invalid');
    const ownId = newRecordId();
    const otherId = newRecordId();
    s.db
      .insert(teamTable)
      .values({ id: 'team-other-lineage', name: 'Other', createdAt: nowMs() })
      .run();
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-other-lineage',
        teamId: 'team-other-lineage',
        name: 'Other Proj',
        repoKind: 'local',
      })
      .run();
    s.db
      .insert(todoTable)
      .values([
        {
          id: ownId,
          teamId: s.team.id,
          projectId,
          title: 'Own',
          spec: 'own spec',
          phase: 'todo',
          phaseAt: nowMs(),
          seqNum: 1,
        },
        {
          id: otherId,
          teamId: 'team-other-lineage',
          projectId: 'proj-other-lineage',
          title: 'Other team todo',
          spec: 'secret spec',
          phase: 'todo',
          phaseAt: nowMs(),
          seqNum: 1,
        },
      ])
      .run();

    const dispatch = dispatchTool(s);
    await expect(
      dispatch({ todoId: ownId, sourceTodoId: ownId, machineId: runnerId }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      dispatch({ sourceTodoId: ownId, supersedesTodoId: 'different-id', machineId: runnerId }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      dispatch({ sourceTodoId: 'missing-todo', machineId: runnerId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(dispatch({ sourceTodoId: otherId, machineId: runnerId })).rejects.toMatchObject({
      status: 404,
    });
  });

  test('handing off a WeChat-origin task on a "?" turn preserves IM chat routing', async () => {
    const { s, runnerId } = createRig();
    const projectId = seedProject(s, 'proj-wechat-handoff', 'cairn-wechat');
    const threadId = 'chief-wechat-handoff';
    seedThread(s, threadId);
    const at = nowMs();
    s.db
      .insert(imConnection)
      .values({
        id: 'conn-wx-lineage',
        teamId: s.team.id,
        userId: s.user.id,
        platform: 'wechat',
        secretCipher: 'enc',
        status: 'ready',
        pairedSenders: [{ id: 'sender-wx-1', chatKey: 'chat-wx-1', name: 'Owner', addedAt: at }],
        createdAt: at,
        updatedAt: at,
      })
      .run();
    seedOwnerTurn(s, threadId, 'im-wechat-orig-1', '请修复微信回传的导出表格列宽', at, {
      state: 'consumed',
      content:
        '[wake:im] provenance=im:wechat:conn-wx-lineage:chat-wx-1\n请修复微信回传的导出表格列宽',
    });
    const first = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['im-wechat-orig-1'],
    })({ title: '微信导出表格列宽', projectId, machineId: runnerId });
    s.db
      .update(todoTable)
      .set({ phase: 'failed' })
      .where(eq(todoTable.id, String(first.todoId)))
      .run();

    seedOwnerTurn(s, threadId, 'msg-wx-q', '？', at + 1_000);
    const retry = await dispatchTool(s, {
      threadId,
      turnOwnerMessageIds: () => ['msg-wx-q'],
    })({ supersedesTodoId: first.todoId, briefing: '重派执行', machineId: runnerId });

    expect(imChatOfTodo(s.db, String(retry.todoId))).toEqual({
      connId: 'conn-wx-lineage',
      chatKey: 'chat-wx-1',
      senderId: 'sender-wx-1',
    });
  });

  test('handing off a task with null request inherits spec and session metadata briefing merged with new briefing', async () => {
    const { s, runnerId, events } = createRig();
    const projectId = seedProject(s, 'proj-meta-brief', 'cairn-meta-brief');
    const priorSessionId = newRecordId();
    const priorTodoId = newRecordId();
    const store = oarStreamStoreOf(s.ctx);
    const ts = nowMs();
    s.db
      .insert(sessionTable)
      .values({
        id: priorSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId: runnerId,
        projectId,
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    store.writeSessionMetadata(priorSessionId, {
      prompt:
        "原需求：修复任务调度超时。\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\napps/server/src/services/scheduler.ts:120\n[End of Coordinator briefing]",
    });
    s.db
      .insert(todoTable)
      .values({
        id: priorTodoId,
        teamId: s.team.id,
        projectId,
        title: '修复任务调度超时',
        spec: '原需求：修复任务调度超时。',
        phase: 'failed',
        phaseAt: ts,
        seqNum: 99,
        latestBuildId: priorSessionId,
        request: null,
      })
      .run();

    const handed = await dispatchTool(s)({
      sourceTodoId: priorTodoId,
      briefing: '改用 Mac mini 复核并修掉',
      machineId: runnerId,
    });
    const prompt = String(
      events.find((event) => event.sessionId === String(handed.workerSessionId))?.prompt ?? '',
    );
    expect(prompt).toContain('原需求：修复任务调度超时。');
    expect(prompt).toContain('apps/server/src/services/scheduler.ts:120');
    expect(prompt).toContain('改用 Mac mini 复核并修掉');
  });

  test('in-place handoffOarSession preserves a 1500-char requirement, decisions, redacts secrets, and keeps brief with queued non-ship follow-up', async () => {
    const { s, runnerId, events } = createRig();
    const projectId = seedProject(s, 'proj-inplace-handoff', 'cairn-inplace-handoff');
    const store = oarStreamStoreOf(s.ctx);
    const sessionId = newRecordId();
    const todoId = newRecordId();
    const ts = nowMs();
    const longRequirement = `核心需求头：${'详细需求段落。'.repeat(240)}核心需求尾 TOKEN=${SECRET}`;
    expect(longRequirement.length).toBeGreaterThan(1_500);
    const decisions: TaskDecision[] = [
      {
        requestId: 'dec-ho-1',
        question: '是否保留老接口？',
        answer: '保持老接口兼容一个月。',
        by: 'person',
        at: ts,
      },
    ];
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId: runnerId,
        projectId,
        status: 'rate_limited',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
    store.writeSessionMetadata(sessionId, {
      prompt: longRequirement,
      workspace: {
        repoKind: 'local',
        projectId,
        localPath: `/srv/${projectId}`,
        baseBranch: null,
      },
    });
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: '长需求交接验证',
        spec: longRequirement,
        phase: 'building',
        phaseAt: ts,
        seqNum: 108,
        latestBuildId: sessionId,
        decisions,
      })
      .run();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'followup-continue-1',
        sessionId,
        teamId: s.team.id,
        machineId: runnerId,
        clientMessageId: 'cm-continue-1',
        text: '继续',
        state: 'queued_offline',
        targetEpoch: null,
        userRecordEmitted: 0,
        failureStreak: 0,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const deterministic = await handoffOarSession(
      {
        db: s.db,
        store,
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        hub: s.hub,
        user: s.user,
      },
      { sessionId },
    );
    expect(deterministic.summaryKind).toBe('deterministic');
    expect(deterministic.brief).toContain('核心需求头：');
    expect(deterministic.brief).toContain('核心需求尾');
    expect(deterministic.brief).toContain('保持老接口兼容一个月。');
    expect(deterministic.brief).not.toContain(SECRET);
    const epoch2Event = events.find(
      (event) => event.sessionId === sessionId && event.runEpoch === 2,
    );
    const epoch2Prompt = String(epoch2Event?.prompt ?? '');
    expect(epoch2Prompt).toContain(deterministic.brief);
    expect(epoch2Prompt).toContain('[Queued follow-up to address now]');
    expect(epoch2Prompt).toContain('继续');

    s.db
      .update(sessionTable)
      .set({ status: 'rate_limited' })
      .where(eq(sessionTable.id, sessionId))
      .run();
    const summarized = await handoffOarSession(
      {
        db: s.db,
        store,
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        hub: s.hub,
        user: s.user,
        summarize: async () => 'Short summary without original goal.',
      },
      { sessionId },
    );
    expect(summarized.summaryKind).toBe('compaction_model');
    expect(summarized.brief).toContain('Original task request:');
    expect(summarized.brief).toContain('核心需求头：');
    expect(summarized.brief).toContain('核心需求尾');
    expect(summarized.brief).toContain('保持老接口兼容一个月。');
    expect(summarized.brief).not.toContain(SECRET);
    expect(summarized.brief).toContain('Short summary without original goal.');
  });

  test('appendTaskDecisionsOnce is idempotent and mergeCoordinatorBriefings enforces budget safely', () => {
    const decisions: TaskDecision[] = [
      {
        requestId: 'req-1',
        question: 'Keep old API?',
        answer: 'Yes, for 30 days.',
        by: 'person',
        at: 1,
      },
    ];
    expect(appendTaskDecisionsOnce('base prompt', undefined)).toBe('base prompt');
    expect(appendTaskDecisionsOnce('base prompt', [])).toBe('base prompt');
    const once = appendTaskDecisionsOnce('base prompt', decisions);
    expect(once).toContain('[cairn task decisions:');
    expect(once).toContain('Yes, for 30 days.');
    expect(appendTaskDecisionsOnce(once, decisions)).toBe(once);

    const nextWithRoom = 'x'.repeat(TASK_BRIEFING_MAX_CHARS - 4);
    expect(mergeCoordinatorBriefings('a  b', nextWithRoom)).toBe(`a\n\n${nextWithRoom}`);
    const nextTight = 'x'.repeat(TASK_BRIEFING_MAX_CHARS - 3);
    expect(mergeCoordinatorBriefings('\uD83D\uDE00', nextTight)).toBe(nextTight);
  });
});
