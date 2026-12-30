import { ASK_USER_QUESTION_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, session, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  closeTaskCardsForSession,
  hasPendingTaskCard,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import {
  createCoordinatorDispatchRuntime,
  handleCompleteTask,
} from '../src/services/coordinator/oar-coordinator-mcp-task-control.js';
import type { CoordinatorMcpDeps } from '../src/services/coordinator/oar-coordinator-mcp-validation.js';
import { ensureChief } from '../src/services/coordinator/service.js';
import { wakeStateToken } from '../src/services/coordinator/wake-state.js';
import { OAR_QUESTION_SESSION_PREFIX } from '../src/services/oar/oar-card-markers.js';
import { canTransitionPhase, PHASE_TRANSITIONS } from '../src/services/tasks/phase.js';
import {
  createAutonomousTodo,
  fallbackUnresolvedWakeTodosToConfirm,
} from '../src/services/tasks/todos.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function createWorld() {
  const s = bootServer();
  servers.push(s);
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadId = 'chief-7818';
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      teamId: s.team.id,
      userId: s.user.id,
      projectId: null,
      sessionId: 'cs-7818',
      title: 'Thread 7818',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const ownerMessageId = 'owner-msg-7818';
  const deps: CoordinatorMcpDeps = {
    db: s.db,
    store: oarWorkerDispatchOf(s.ctx).store,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    convHub: s.convHub,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-7818',
    threadId,
    projectId: null,
    attachmentsDir: s.attachmentsDir,
    dataDir: s.dataDir,
    turnId: () => 'turn-7818',
    turnOwnerMessageIds: () => [ownerMessageId],
  };
  return {
    s,
    deps,
    runtime: createCoordinatorDispatchRuntime(deps),
    threadId,
    ownerMessageId,
    now,
  };
}

function addSess(s: TestServer, id: string) {
  const now = Date.now();
  s.db
    .insert(session)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      status: 'completed',
      epochCursors: {},
      runEpoch: 1,
      ship: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function addCard(s: TestServer, threadId: string, sessionId: string, id: string) {
  writeQuestion(
    s.db,
    threadId,
    id,
    {
      kind: ASK_USER_QUESTION_KIND,
      status: 'pending',
      answers: null,
      questions: [{ header: 'Clarify', question: 'Option?', options: [], multiSelect: false }],
      askedFor: [`${OAR_QUESTION_SESSION_PREFIX}${sessionId}`],
      requestId: id,
    } as Parameters<typeof writeQuestion>[3],
    Date.now(),
  );
}

describe('todo resolution ownership (#7818)', () => {
  test('allows confirm phase to transition to expected targets', () => {
    expect(PHASE_TRANSITIONS.confirm).toEqual([
      'building',
      'planning',
      'needs_input',
      'waiting_merge',
      'done',
      'failed',
      'queued',
      'closed',
    ]);
    expect(canTransitionPhase('confirm', 'done')).toBe(true);
    expect(canTransitionPhase('confirm', 'waiting_merge')).toBe(true);
    expect(canTransitionPhase('confirm', 'needs_input')).toBe(true);
  });

  test('defaults todo.mode to execute and persists plan/lookup', () => {
    const { s } = createWorld();
    const mk = (title: string, mode?: 'plan' | 'execute' | 'lookup') =>
      createAutonomousTodo(
        { db: s.db, hub: s.hub, user: s.user },
        {
          teamId: s.team.id,
          projectId: null,
          title,
          spec: 'spec',
          ...(mode ? { mode } : {}),
          createdBy: null,
          ownerId: null,
        },
      );
    expect(mk('Default').mode).toBe('execute');
    expect(mk('Plan', 'plan').mode).toBe('plan');
    expect(mk('Lookup', 'lookup').mode).toBe('lookup');
  });

  test('complete_task enforces G1, G2, summary check, and terminal guard with 409', async () => {
    const { s, deps, runtime, threadId } = createWorld();
    const item = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId: null,
        title: 'Exec',
        spec: 'spec',
        createdBy: null,
        ownerId: null,
      },
    );
    addSess(s, 'sess-g1');
    s.db
      .update(todo)
      .set({ phase: 'waiting_merge', hasChanges: true, latestBuildId: 'sess-g1' })
      .where(eq(todo.id, item.id))
      .run();
    await expect(
      handleCompleteTask(deps, runtime, { todoId: item.id, summary: 'done' }),
    ).rejects.toMatchObject({ status: 409 });

    s.db
      .update(todo)
      .set({ phase: 'building', hasChanges: false })
      .where(eq(todo.id, item.id))
      .run();
    addCard(s, threadId, 'sess-g1', 'card-g2');
    expect(hasPendingTaskCard(s.db, 'sess-g1')).toBe(true);
    await expect(
      handleCompleteTask(deps, runtime, { todoId: item.id, summary: 'done' }),
    ).rejects.toMatchObject({ status: 409 });

    closeTaskCardsForSession({ db: s.db }, 'sess-g1', 'worker ended', { cancelKind: 'task_ended' });
    expect(hasPendingTaskCard(s.db, 'sess-g1')).toBe(false);
    await expect(
      handleCompleteTask(deps, runtime, { todoId: item.id, summary: '   ' }),
    ).rejects.toMatchObject({ status: 409 });

    expect(
      await handleCompleteTask(deps, runtime, { todoId: item.id, summary: 'No diff needed.' }),
    ).toMatchObject({ ok: true, todoId: item.id, phase: 'done' });
    s.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, item.id)).run();
    await expect(
      handleCompleteTask(deps, runtime, { todoId: item.id, summary: 'done' }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test('complete_task G3 requires verified ownerQuote for plan-mode and steer clears quote', async () => {
    const { s, deps, runtime, threadId, ownerMessageId, now } = createWorld();
    s.db
      .insert(chiefMessage)
      .values({
        id: ownerMessageId,
        threadId,
        role: 'user',
        content: [{ type: 'text', text: 'Plan approved, close it.' }],
        createdAt: now,
      })
      .run();
    const plan = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId: null,
        title: 'Plan',
        spec: 'spec',
        mode: 'plan',
        createdBy: null,
        ownerId: null,
      },
    );
    addSess(s, 'sess-plan');
    s.db
      .update(todo)
      .set({ phase: 'confirm', latestBuildId: 'sess-plan', mergeRequestMessageId: 'old-q' })
      .where(eq(todo.id, plan.id))
      .run();
    await expect(
      handleCompleteTask(deps, runtime, { todoId: plan.id, summary: 'Plan done.' }),
    ).rejects.toMatchObject({ status: 409 });
    runtime.reopenSteeredTodo('sess-plan');
    const after = s.db.select().from(todo).where(eq(todo.id, plan.id)).get();
    expect(after?.phase).toBe('building');
    expect(after?.mergeRequestMessageId).toBeNull();
    expect(
      await handleCompleteTask(deps, runtime, {
        todoId: plan.id,
        summary: 'Accepted.',
        ownerQuote: 'Plan approved, close it.',
      }),
    ).toMatchObject({ ok: true, todoId: plan.id, phase: 'done' });
  });

  test('fail-closed wake-end fallback moves zero-diff todo to confirm on no_action', () => {
    const { s } = createWorld();
    const item = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId: null,
        title: 'ZD',
        spec: 'spec',
        createdBy: null,
        ownerId: null,
      },
    );
    s.db
      .update(todo)
      .set({ phase: 'building', hasChanges: false })
      .where(eq(todo.id, item.id))
      .run();
    const prompt = `Wake ${wakeStateToken('headline-worker', item.id)}`;
    expect(
      fallbackUnresolvedWakeTodosToConfirm({
        db: s.db,
        prompt,
        outcomeKind: 'reply',
        resultStatus: 'completed',
      }),
    ).toEqual([]);
    expect(
      fallbackUnresolvedWakeTodosToConfirm({
        db: s.db,
        prompt,
        outcomeKind: 'no_action',
        resultStatus: 'completed',
      }),
    ).toEqual([item.id]);
    expect(s.db.select().from(todo).where(eq(todo.id, item.id)).get()?.phase).toBe('confirm');
  });
});
