import { LEGACY_APPROVAL_LABELS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chief,
  chiefThread,
  machine,
  oarSessionFollowup,
  project as projectTable,
  session,
  todo,
  todoRun,
} from '../src/db/schema.js';
import { answerProposal } from '../src/runtime/actions/action-proposals.js';
import { proposeAction } from '../src/runtime/actions/proposal-store.js';
import { bootServer } from './helpers.js';

const APPROVE_CHOICE = LEGACY_APPROVAL_LABELS.approve;
const REFUSE_CHOICE = LEGACY_APPROVAL_LABELS.refuse;

function setupWorld() {
  const s = bootServer();
  s.db
    .insert(machine)
    .values({ id: 'machine-1', teamId: s.team.id, name: 'm1', online: true })
    .run();
  s.db.insert(projectTable).values({ id: 'project-a', teamId: s.team.id, name: 'Alpha' }).run();
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread-a',
      chiefId: 'chief-a',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'thread-a',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'thread-a',
      sessionOpenedAt: 1,
    })
    .run();
  return s;
}

function proposeTodoDelete(
  s: ReturnType<typeof setupWorld>,
  todoIds: string[],
  versions: Record<string, number>,
) {
  const proposed = proposeAction(s.db, {
    teamId: s.team.id,
    actionId: 'todo.delete',
    targetId: todoIds[0] ?? 'todo-1',
    input: { todoIds, versions },
    threadId: 'thread-a',
    scopeProjectId: 'project-a',
    card: [
      {
        header: 'Confirm',
        question: 'Delete task?',
        options: [
          { label: APPROVE_CHOICE, decision: 'allow-once' },
          { label: REFUSE_CHOICE, decision: 'refuse' },
        ],
      },
    ],
  });
  return proposed.proposalId;
}

describe('todo.delete approval proposal cascade cleanup', () => {
  test('stops live task apps and cancels pending OAR followups after approving todo.delete', () => {
    const s = setupWorld();
    const sent: unknown[] = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, 'machine-1', (ev) => sent.push(ev));
    try {
      s.db
        .insert(todo)
        .values({
          id: 'todo-app-1',
          teamId: s.team.id,
          projectId: 'project-a',
          title: 'Running app task',
          phase: 'done',
          phaseAt: 1,
          seqNum: 1,
          v: 1,
          latestBuildId: 'sess-ended-1',
          app: {
            name: 'dev',
            command: 'npm run dev',
            cwd: '/tmp/app',
            machineId: 'machine-1',
            status: 'running',
            sessionId: 'sess-ended-1',
            offeredAt: 90,
            port: 4173,
            startedAt: 100,
          },
        })
        .run();
      s.db
        .insert(session)
        .values([
          {
            id: 'sess-ended-1',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            epochCursors: {},
            status: 'completed',
            machineId: 'machine-1',
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'sess-run-2',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            epochCursors: {},
            status: 'completed',
            machineId: 'machine-1',
            createdAt: 1,
            updatedAt: 2,
          },
        ])
        .run();
      s.db
        .insert(todoRun)
        .values({ todoId: 'todo-app-1', runId: 'sess-run-2', createdAt: 1 })
        .run();
      s.db
        .insert(oarSessionFollowup)
        .values([
          {
            id: 'fu-1',
            sessionId: 'sess-ended-1',
            teamId: s.team.id,
            machineId: 'machine-1',
            clientMessageId: 'cm-1',
            text: 'pending followup 1',
            state: 'queued_offline',
            createdAt: 10,
            updatedAt: 10,
          },
          {
            id: 'fu-2',
            sessionId: 'sess-run-2',
            teamId: s.team.id,
            machineId: 'machine-1',
            clientMessageId: 'cm-2',
            text: 'pending followup 2',
            state: 'queued_turn',
            createdAt: 11,
            updatedAt: 11,
          },
        ])
        .run();

      const proposalId = proposeTodoDelete(s, ['todo-app-1'], { 'todo-app-1': 1 });
      const answered = answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, machineHub: s.machineHub, user: s.user },
        {
          proposalId,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: s.user.id,
          viaCard: true,
        },
      );

      expect(answered.status).toBe('executed');
      expect(s.db.select().from(todo).where(eq(todo.id, 'todo-app-1')).get()).toBeUndefined();
      expect(sent).toContainEqual({
        type: 'machine.app.stop',
        todoId: 'todo-app-1',
      });
      expect(s.db.select().from(oarSessionFollowup).all()).toHaveLength(0);
    } finally {
      unsub();
      s.dispose();
    }
  });

  test('rejects todo.delete when an active OAR session exists in todoRun and does not stop its app', () => {
    const s = setupWorld();
    const sent: unknown[] = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, 'machine-1', (ev) => sent.push(ev));
    try {
      s.db
        .insert(todo)
        .values({
          id: 'todo-active-run',
          teamId: s.team.id,
          projectId: 'project-a',
          title: 'Active run task',
          phase: 'building',
          phaseAt: 1,
          seqNum: 1,
          v: 1,
          latestBuildId: null,
          app: {
            name: 'dev',
            command: 'npm run dev',
            cwd: '/tmp/app',
            machineId: 'machine-1',
            status: 'running',
            sessionId: 'sess-active-run',
            offeredAt: 90,
            port: 4174,
            startedAt: 100,
          },
        })
        .run();
      s.db
        .insert(session)
        .values({
          id: 'sess-active-run',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          epochCursors: {},
          status: 'active',
          machineId: 'machine-1',
          createdAt: 1,
          updatedAt: 2,
        })
        .run();
      s.db
        .insert(todoRun)
        .values({ todoId: 'todo-active-run', runId: 'sess-active-run', createdAt: 1 })
        .run();

      const proposalId = proposeTodoDelete(s, ['todo-active-run'], { 'todo-active-run': 1 });
      const answered = answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, machineHub: s.machineHub, user: s.user },
        {
          proposalId,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: s.user.id,
          viaCard: true,
        },
      );

      expect(answered.status).toBe('failed');
      expect(s.db.select().from(todo).where(eq(todo.id, 'todo-active-run')).get()).toBeDefined();
      expect(sent).toEqual([]);
    } finally {
      unsub();
      s.dispose();
    }
  });
});
