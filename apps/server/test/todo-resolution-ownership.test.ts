import { ASK_USER_QUESTION_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, session, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { canTransitionPhase, PHASE_TRANSITIONS } from '../src/runtime/tasks/phase.js';
import {
  createAutonomousTodo,
  fallbackUnresolvedWakeTodosToConfirm,
} from '../src/runtime/tasks/todos.js';
import {
  closeTaskCardsForSession,
  hasPendingTaskCard,
  writeQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import { createCoordinatorDispatchRuntime } from '../src/services/coordinator/oar-coordinator-mcp-task-control.js';
import type { CoordinatorMcpDeps } from '../src/services/coordinator/oar-coordinator-mcp-validation.js';
import { ensureChief } from '../src/services/coordinator/service.js';
import { wakeStateToken } from '../src/services/coordinator/wake-state.js';
import { OAR_QUESTION_SESSION_PREFIX } from '../src/services/oar/oar-card-markers.js';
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
    expect(PHASE_TRANSITIONS.needs_input).toEqual([
      'building',
      'queued',
      'waiting_merge',
      'failed',
      'done',
      'closed',
    ]);
    expect(canTransitionPhase('needs_input', 'done')).toBe(true);
    expect(canTransitionPhase('needs_input', 'waiting_merge')).toBe(true);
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

  test('steer clears mergeRequestMessageId on plan-mode task', async () => {
    const { s, runtime } = createWorld();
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
      .set({ phase: 'needs_input', latestBuildId: 'sess-plan', mergeRequestMessageId: 'old-q' })
      .where(eq(todo.id, plan.id))
      .run();
    runtime.reopenSteeredTodo('sess-plan');
    const after = s.db.select().from(todo).where(eq(todo.id, plan.id)).get();
    expect(after?.phase).toBe('building');
    expect(after?.mergeRequestMessageId).toBeNull();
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
    expect(s.db.select().from(todo).where(eq(todo.id, item.id)).get()?.phase).toBe('needs_input');
  });
});
