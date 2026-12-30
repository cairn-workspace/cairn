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
import { deleteProject } from '../src/state/projects/projects.js';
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
  s.db.insert(projectTable).values({ id: 'project-b', teamId: s.team.id, name: 'Beta' }).run();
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

function seedSessionWithFollowup(
  s: ReturnType<typeof setupWorld>,
  opts: {
    sessionId: string;
    projectId: string | null;
    followupId: string;
    state: 'queued_offline' | 'queued_turn' | 'delivered';
  },
) {
  s.db
    .insert(session)
    .values({
      id: opts.sessionId,
      teamId: s.team.id,
      machineId: 'machine-1',
      projectId: opts.projectId,
      kind: 'worker',
      runtime: 'claude',
      status: 'completed',
      runEpoch: 1,
      epochCursors: {},
      createdAt: 100,
      updatedAt: 100,
    })
    .run();
  s.db
    .insert(oarSessionFollowup)
    .values({
      id: opts.followupId,
      sessionId: opts.sessionId,
      teamId: s.team.id,
      machineId: 'machine-1',
      clientMessageId: `msg-${opts.followupId}`,
      text: 'pending followup',
      state: opts.state,
      createdAt: 100,
      updatedAt: 100,
    })
    .run();
}

describe('project delete OAR followup cascade cleanup', () => {
  test('deleteProject cancels pending OAR followups for project sessions, todo latestBuildId, and todoRun history while preserving other projects', () => {
    const s = setupWorld();
    seedSessionWithFollowup(s, {
      sessionId: 'sess-direct-project',
      projectId: 'project-a',
      followupId: 'fu-direct',
      state: 'queued_offline',
    });
    seedSessionWithFollowup(s, {
      sessionId: 'sess-latest-build',
      projectId: null,
      followupId: 'fu-latest',
      state: 'queued_turn',
    });
    seedSessionWithFollowup(s, {
      sessionId: 'sess-run-history',
      projectId: null,
      followupId: 'fu-history',
      state: 'queued_offline',
    });
    seedSessionWithFollowup(s, {
      sessionId: 'sess-other-project',
      projectId: 'project-b',
      followupId: 'fu-other',
      state: 'queued_offline',
    });
    s.db
      .insert(todo)
      .values({
        id: 'todo-a1',
        teamId: s.team.id,
        projectId: 'project-a',
        title: 'Task A1',
        phase: 'done',
        phaseAt: 100,
        seqNum: 1,
        latestBuildId: 'sess-latest-build',
        v: 1,
      })
      .run();
    s.db
      .insert(todoRun)
      .values({
        todoId: 'todo-a1',
        runId: 'sess-run-history',
        createdAt: 100,
      })
      .run();

    expect(deleteProject(s.svc, 'project-a')).toBe(true);

    const remaining = s.db
      .select({ id: oarSessionFollowup.id })
      .from(oarSessionFollowup)
      .all()
      .map((r) => r.id);
    expect(remaining).toEqual(['fu-other']);
  });

  test('approved project.delete proposal cancels pending OAR followups while refused proposal preserves them', () => {
    const s = setupWorld();
    seedSessionWithFollowup(s, {
      sessionId: 'sess-prop',
      projectId: 'project-a',
      followupId: 'fu-prop',
      state: 'queued_offline',
    });

    const propose = () =>
      proposeAction(s.db, {
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'project-a',
        input: { projectId: 'project-a' },
        threadId: 'thread-a',
        scopeProjectId: 'project-a',
        card: [
          {
            header: 'Confirm',
            question: 'Delete project?',
            options: [
              { label: APPROVE_CHOICE, decision: 'allow-once' },
              { label: REFUSE_CHOICE, decision: 'refuse' },
            ],
          },
        ],
      }).proposalId;

    const refusedId = propose();
    const refusedRes = answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, machineHub: s.machineHub, user: s.user },
      {
        proposalId: refusedId,
        teamId: s.team.id,
        decision: 'refuse',
        decidedBy: s.user.id,
        viaCard: true,
      },
    );
    expect(refusedRes.status).toBe('refused');
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.id, 'fu-prop')).all(),
    ).toHaveLength(1);

    const approvedId = propose();
    const approvedRes = answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, machineHub: s.machineHub, user: s.user },
      {
        proposalId: approvedId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: s.user.id,
        viaCard: true,
      },
    );
    expect(approvedRes.status).toBe('executed');
    expect(
      s.db.select().from(oarSessionFollowup).where(eq(oarSessionFollowup.id, 'fu-prop')).all(),
    ).toHaveLength(0);
  });
});
