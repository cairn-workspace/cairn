import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import type { CoordinatorMcpDeps } from '../src/runtime/coordinator/oar-coordinator-mcp-validation.js';
import { deliverPendingSteers } from '../src/runtime/coordinator/oar-coordinator-supervisor/steer.js';
import type {
  ManagedThreadSession,
  SupervisorState,
} from '../src/runtime/coordinator/oar-coordinator-supervisor/types.js';
import { bootServer, insertMachine } from './helpers.js';

function createRig() {
  const s = bootServer();
  const machineId = insertMachine(s, { name: 'runner-9017' });
  const events: Array<Record<string, unknown>> = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
    events.push(ev as Record<string, unknown>);
  });
  return { s, machineId, events };
}

function seedOwnerMessage(
  s: ReturnType<typeof bootServer>,
  threadId: string,
  msgId: string,
  text: string,
  createdAt = nowMs(),
) {
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: s.team.id,
      chiefId: 'chief-9017',
      userId: s.user.id,
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: createdAt,
      title: 'Chief',
      createdAt,
      updatedAt: createdAt,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: msgId,
      threadId,
      role: 'user',
      content: text,
      origin: 'user',
      createdAt,
    })
    .run();
}

function depsOf(
  s: ReturnType<typeof bootServer>,
  threadId: string,
  getOwnerMessageIds: () => readonly string[],
  getTurnId: () => string | null,
): CoordinatorMcpDeps {
  return {
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-9017',
    attachmentsDir: s.attachmentsDir,
    threadId,
    turnOwnerMessageIds: getOwnerMessageIds,
    turnId: getTurnId,
  };
}

describe('dispatch_task scoped attachment isolation & post-output steer reset (#9017)', () => {
  test('does not clone parent message screenshots onto an unrelated text-only split task', async () => {
    const { s } = createRig();
    const threadId = 'chief-9017-split-att';
    const att1 = `![shot1.png](attachment:${s.team.id}/AJRp_MooiOuw7qwoNu2v7.png)`;
    const att2 = `![shot2.png](attachment:${s.team.id}/1Go21pykeXTPiBip623zP.png)`;
    const att3 = `![shot3.png](attachment:${s.team.id}/cpbiFYIwK9kx1ao3H9dJK.png)`;
    const combinedOwnerText = [
      '1. 输入框变小与图片右键复制有问题，见下面三张截图：',
      att1,
      att2,
      att3,
      '2. 排查 Worker ReplyUi 与合并延迟问题',
    ].join('\n');

    seedOwnerMessage(s, threadId, 'msg-split-3shots', combinedOwnerText);
    const deps = depsOf(
      s,
      threadId,
      () => ['msg-split-3shots'],
      () => 'turn-9017-split',
    );
    const runtime = createCoordinatorDispatchRuntime(deps);

    const taskA = (await handleDispatchTask(deps, runtime, {
      title: '输入框变小与图片右键复制',
      scopeQuotes: ['1. 输入框变小与图片右键复制有问题，见下面三张截图：', att1, att2, att3],
    } as Record<string, unknown>)) as Record<string, unknown>;

    const taskB = (await handleDispatchTask(deps, runtime, {
      title: '排查 Worker ReplyUi 与合并延迟',
      scopeQuotes: ['2. 排查 Worker ReplyUi 与合并延迟问题'],
    } as Record<string, unknown>)) as Record<string, unknown>;

    const rowA = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(taskA.todoId)))
      .get();
    const rowB = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(taskB.todoId)))
      .get();

    expect(String(rowA?.spec ?? '')).toContain('AJRp_MooiOuw7qwoNu2v7.png');
    expect(String(rowA?.spec ?? '')).toContain('1Go21pykeXTPiBip623zP.png');
    expect(String(rowA?.spec ?? '')).toContain('cpbiFYIwK9kx1ao3H9dJK.png');

    expect(String(rowB?.spec ?? '')).toContain('排查 Worker ReplyUi 与合并延迟问题');
    expect(String(rowB?.spec ?? '')).not.toContain('AJRp_MooiOuw7qwoNu2v7');
    expect(String(rowB?.spec ?? '')).not.toContain('1Go21pykeXTPiBip623zP');
    expect(String(rowB?.spec ?? '')).not.toContain('cpbiFYIwK9kx1ao3H9dJK');
    expect(rowB?.userSpecAttachmentIds ?? []).toEqual([]);
  });

  test('post-output steer resets turnOwnerMessageIds so follow-up dispatch does not leak earlier turn questions', async () => {
    const { s } = createRig();
    const threadId = 'chief-9017-post-steer';
    const stepId = 'step-9017-1';
    const t0 = nowMs();

    seedOwnerMessage(s, threadId, 'msg-old-1', '这个定时轮询的状态就不对', t0);
    seedOwnerMessage(s, threadId, 'msg-old-2', '我记得不是有个 Watch 吗？', t0 + 10);
    seedOwnerMessage(s, threadId, 'msg-old-3', '好多 PR 都没合并', t0 + 20);
    seedOwnerMessage(s, threadId, 'msg-new-bug', '回复里的 mark 标签没被渲染而裸露显示', t0 + 1000);

    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        state: 'consumed',
        entryId: '1',
        content: '这个定时轮询的状态就不对',
        ownerMessageIds: ['msg-old-1', 'msg-old-2', 'msg-old-3'],
        createdAt: t0,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-9017-1',
        threadId,
        stepId,
        kind: 'steer',
        state: 'pending',
        content: '回复里的 mark 标签没被渲染而裸露显示',
        ownerMessageIds: ['msg-new-bug'],
        createdAt: t0 + 1000,
      })
      .run();

    const turnOwnerMessageIdsRef: { current: readonly string[] } = {
      current: ['msg-old-1', 'msg-old-2', 'msg-old-3'],
    };
    const turnIdRef: { current: string | null } = { current: 'turn-9017-initial' };

    const managed = {
      threadId,
      teamId: s.team.id,
      turnPromptRef: { current: '这个定时轮询的状态就不对' },
      turnOwnerMessageIdsRef,
      turnIdRef,
      steerDeliveries: Promise.resolve(),
      inFlight: {
        messageId: stepId,
        hasVisibleOutput: () => true,
        unansweredUserPrompts: () => [],
        unsuppressStream: () => {},
        beginInterruptDelivery: () => {},
        endInterruptDelivery: () => {},
      },
      live: {
        deliver: async () => ({ landed: 'steered' as const }),
      },
    } as unknown as ManagedThreadSession;

    const state = {
      deps: { db: s.db },
      threads: new Map([[threadId, managed]]),
    } as unknown as SupervisorState;

    const { steered } = await deliverPendingSteers(state, threadId, stepId);
    expect(steered).toBe(true);
    expect(turnOwnerMessageIdsRef.current).toEqual(['msg-new-bug']);
    expect(turnIdRef.current).not.toBe('turn-9017-initial');

    const deps = depsOf(
      s,
      threadId,
      () => turnOwnerMessageIdsRef.current,
      () => turnIdRef.current,
    );
    const runtime = createCoordinatorDispatchRuntime(deps);
    const dispatched = (await handleDispatchTask(deps, runtime, {
      title: '回复里的 mark 标签没被渲染而裸露显示',
    } as Record<string, unknown>)) as Record<string, unknown>;

    const row = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(dispatched.todoId)))
      .get();
    const spec = String(row?.spec ?? '');
    expect(spec).toContain('回复里的 mark 标签没被渲染而裸露显示');
    expect(spec).not.toContain('这个定时轮询的状态就不对');
    expect(spec).not.toContain('我记得不是有个 Watch 吗');
    expect(spec).not.toContain('好多 PR 都没合并');
  });

  test('pre-output steer keeps unanswered earlier ownerMessageIds merged', async () => {
    const { s } = createRig();
    const threadId = 'chief-9017-pre-steer';
    const stepId = 'step-9017-pre';
    const t0 = nowMs();

    seedOwnerMessage(s, threadId, 'msg-pre-1', '帮我修一下导出按钮', t0);
    seedOwnerMessage(s, threadId, 'msg-pre-2', '顺便加上 CSV 支持', t0 + 100);

    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        state: 'consumed',
        entryId: '1',
        content: '帮我修一下导出按钮',
        ownerMessageIds: ['msg-pre-1'],
        createdAt: t0,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-9017-pre',
        threadId,
        stepId,
        kind: 'steer',
        state: 'pending',
        content: '顺便加上 CSV 支持',
        ownerMessageIds: ['msg-pre-2'],
        createdAt: t0 + 100,
      })
      .run();

    const turnOwnerMessageIdsRef: { current: readonly string[] } = { current: ['msg-pre-1'] };
    const turnIdRef: { current: string | null } = { current: 'turn-9017-pre' };

    const managed = {
      threadId,
      teamId: s.team.id,
      turnPromptRef: { current: '帮我修一下导出按钮' },
      turnOwnerMessageIdsRef,
      turnIdRef,
      steerDeliveries: Promise.resolve(),
      inFlight: {
        messageId: stepId,
        hasVisibleOutput: () => false,
        unansweredUserPrompts: () => ['帮我修一下导出按钮'],
        unsuppressStream: () => {},
        beginInterruptDelivery: () => {},
        endInterruptDelivery: () => {},
      },
      live: {
        deliver: async () => ({ landed: 'steered' as const }),
      },
    } as unknown as ManagedThreadSession;

    const state = {
      deps: { db: s.db },
      threads: new Map([[threadId, managed]]),
    } as unknown as SupervisorState;

    const { steered } = await deliverPendingSteers(state, threadId, stepId);
    expect(steered).toBe(true);
    expect(turnOwnerMessageIdsRef.current).toEqual(['msg-pre-1', 'msg-pre-2']);
    expect(turnIdRef.current).toBe('turn-9017-pre');
  });
});
