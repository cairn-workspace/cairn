import { CHIEF_TURN_ERROR_KIND } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { coordinatorTurnRow } from '../src/services/coordinator/coordinator-inputs.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import type { MachineDeps } from '../src/services/machines/machine-deps.js';
import { settleCoordinatorTurn } from '../src/services/oar/agent-turn-kernel.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const wake = (todoId: string, text: string) =>
  `[wake:settle] provenance=watch:${todoId}\n任务 [${text}](todo:${todoId}) status=completed。`;

function world() {
  const s: TestServer = bootServer();
  disposables.push(() => s.dispose());
  insertMachine(s, { name: 'runner-1' });
  seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' });
  const threadId = coordinatorThreadRow(s.svc, ensureChief(s.svc, s.team.id)).id;
  const deps: MachineDeps = {
    ...s.svc,
    box: s.secretBox,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
  };
  let at = Date.now() - 10_000;
  const addTurn = (
    id: string,
    content: string,
    state: 'consumed' | 'pending',
    opts: { failed?: boolean; owners?: string[] } = {},
  ) => {
    at += 10;
    s.db
      .insert(coordinatorInput)
      .values({
        id,
        threadId,
        stepId: id,
        kind: 'initial',
        content,
        ownerMessageIds: opts.owners ?? [],
        state,
        entryId: state === 'consumed' ? `entry-${id}` : null,
        createdAt: at,
      })
      .run();
    if (opts.failed === true) {
      s.db
        .insert(chiefMessage)
        .values({
          id: `chief-err-${id}`,
          threadId,
          role: 'system',
          content: JSON.stringify({ kind: CHIEF_TURN_ERROR_KIND, message: 'quota' }),
          createdAt: at + 1,
        })
        .run();
    }
  };
  const steer = (stepId: string, content: string, owner: string) => {
    at += 10;
    s.db
      .insert(coordinatorInput)
      .values({
        id: `steer-${owner}`,
        threadId,
        stepId,
        kind: 'steer',
        content,
        ownerMessageIds: [owner],
        state: 'consumed',
        entryId: `entry-steer-${owner}`,
        createdAt: at,
      })
      .run();
    s.db
      .update(coordinatorInput)
      .set({ ownerMessageIds: [owner] })
      .where(eq(coordinatorInput.id, stepId))
      .run();
  };
  const succeed = (id: string) =>
    settleCoordinatorTurn(
      deps,
      coordinatorTurnRow(
        {
          id,
          stepId: id,
          threadId,
          content: '',
          ownerMessageIds: [],
          createdAt: at,
          state: 'consumed',
        },
        undefined,
        { status: 'claimed' },
      ),
      { status: 'success' },
    );
  const queued = () =>
    s.db
      .select()
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
      .all();
  const errorRows = () =>
    s.db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((row) => row.id.startsWith('chief-err-'));
  return { addTurn, steer, succeed, queued, errorRows };
}

describe('a worker report that failed to reach the Coordinator is not dropped by a later turn', () => {
  test('a report whose turn failed on quota reaches the Coordinator after the owner turn that ran next succeeded', () => {
    const w = world();
    w.addTurn('turn-report-a', wake('todo-a', '修登录页'), 'consumed', { failed: true });
    w.addTurn('turn-owner', '进度怎么样', 'consumed', { owners: ['owner-msg'] });

    w.succeed('turn-owner');

    const queued = w.queued();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain('todo:todo-a');
    expect(w.errorRows().map((row) => row.id)).toEqual([]);
  });

  test('a failed report whose task a later successful wake already carried is not delivered twice', () => {
    const w = world();
    w.addTurn('turn-old', wake('todo-a', '修登录页 旧'), 'consumed', { failed: true });
    w.addTurn('turn-new', wake('todo-a', '修登录页 新'), 'consumed');

    w.succeed('turn-new');

    expect(w.queued()).toHaveLength(0);
  });

  test('only the reports the succeeded turn did not carry come back, folded into one wake', () => {
    const w = world();
    w.addTurn('turn-a', wake('todo-a', '任务甲'), 'consumed', { failed: true });
    w.addTurn('turn-b', wake('todo-b', '任务乙'), 'consumed', { failed: true });
    w.addTurn('turn-a2', wake('todo-a', '任务甲 新'), 'consumed');

    w.succeed('turn-a2');

    const queued = w.queued();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain('todo:todo-b');
    expect(queued[0]?.content).not.toContain('todo:todo-a');
  });

  test('a failed owner message is not asked again once a later turn answered', () => {
    const w = world();
    w.addTurn('turn-owner-1', '先做这个', 'consumed', { failed: true, owners: ['owner-1'] });
    w.addTurn('turn-owner-2', '进度怎么样', 'consumed', { owners: ['owner-2'] });

    w.succeed('turn-owner-2');

    expect(w.queued()).toHaveLength(0);
  });

  test('reports that failed before the previous successful turn are not resurrected', () => {
    const w = world();
    w.addTurn('turn-stale', wake('todo-a', '很久以前'), 'consumed', { failed: true });
    w.addTurn('turn-ok-1', '你好', 'consumed', { owners: ['owner-1'] });
    w.addTurn('turn-ok-2', '再问一个', 'consumed', { owners: ['owner-2'] });

    w.succeed('turn-ok-2');

    expect(w.queued()).toHaveLength(0);
  });

  test('a report whose failed turn had taken an owner steer comes back without the steer text', () => {
    const w = world();
    w.addTurn('turn-report-a', wake('todo-a', '修登录页'), 'consumed', { failed: true });
    w.steer('turn-report-a', '顺便把按钮改成蓝色', 'owner-steer');
    w.addTurn('turn-owner', '进度怎么样', 'consumed', { owners: ['owner-msg'] });

    w.succeed('turn-owner');

    const queued = w.queued();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toContain('todo:todo-a');
    expect(queued[0]?.content).not.toContain('蓝色');
    expect(queued[0]?.ownerMessageIds).toEqual([]);
  });
});
