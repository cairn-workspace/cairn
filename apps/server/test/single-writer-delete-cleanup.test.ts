import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ENDED_OAR_SESSION_STATUSES,
  NON_ENDED_OAR_SESSION_STATUSES,
  type OarSessionStatus,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { actionProposal, project, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { answerProposal } from '../src/services/actions/action-proposals.js';
import {
  deleteProject,
  deleteProjectInTx,
  finalizeProjectDelete,
} from '../src/services/projects/projects.js';
import { bootServer, postProject } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

async function seedTodoDeleteProposal(
  s: ReturnType<typeof bootServer>,
  status: OarSessionStatus,
  tag: string,
) {
  const projectId = await postProject(s.app, `Proj-${tag}-${status}`);
  const now = nowMs();
  const todoId = `todo-${tag}-${status}`;
  const sessionId = `sess-${tag}-${status}`;
  const proposalId = `prop-${tag}-${status}`;
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: `Task ${tag} ${status}`,
      phase: 'building',
      phaseAt: now,
      seqNum: 101,
      latestBuildId: sessionId,
      v: 1,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      status,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .insert(actionProposal)
    .values({
      id: proposalId,
      teamId: s.team.id,
      actionId: 'todo.delete',
      targetId: todoId,
      inputJson: JSON.stringify({ todoIds: [todoId], versions: { [todoId]: 1 } }),
      inputHash: `hash-${tag}-${status}`,
      status: 'pending',
      expiresAt: now + 60_000,
      createdAt: now,
    })
    .run();
  return { todoId, proposalId };
}

describe('single-writer delete cleanup (#8182)', () => {
  test.each(NON_ENDED_OAR_SESSION_STATUSES)(
    'todo.delete proposal fails closed for non-ended session status %s',
    async (status) => {
      const s = bootServer();
      disposables.push(() => s.dispose());
      const { todoId, proposalId } = await seedTodoDeleteProposal(s, status, 'block');
      const result = answerProposal(
        { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir, hub: s.hub, user: s.user },
        { proposalId, teamId: s.team.id, decision: 'allow-once', decidedBy: s.user.id },
      );
      expect(result.status).toBe('failed');
      expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()).toBeDefined();
    },
  );

  test.each(ENDED_OAR_SESSION_STATUSES)(
    'todo.delete proposal executes for ended session status %s',
    async (status) => {
      const s = bootServer();
      disposables.push(() => s.dispose());
      const { todoId, proposalId } = await seedTodoDeleteProposal(s, status, 'allow');
      const result = answerProposal(
        { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir, hub: s.hub, user: s.user },
        { proposalId, teamId: s.team.id, decision: 'allow-once', decidedBy: s.user.id },
      );
      expect(result.status).toBe('executed');
      expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()).toBeUndefined();
    },
  );

  test('project.delete proposal removes DB row, disk memory dir, and publishes projectUpdated', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const targetId = await postProject(s.app, 'Proposal Delete Target');
    const siblingId = await postProject(s.app, 'Proposal Delete Sibling');
    const targetDir = join(s.dataDir, 'memory', 'teams', s.team.id, 'projects', targetId);
    const siblingDir = join(s.dataDir, 'memory', 'teams', s.team.id, 'projects', siblingId);
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(targetDir, 'notes.md'), '# target\n');
    writeFileSync(join(siblingDir, 'notes.md'), '# sibling\n');

    const now = nowMs();
    const proposalId = 'prop-project-delete-single-writer';
    s.db
      .insert(actionProposal)
      .values({
        id: proposalId,
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId,
        inputJson: JSON.stringify({ projectId: targetId }),
        inputHash: 'hash-project-delete',
        status: 'pending',
        expiresAt: now + 60_000,
        createdAt: now,
      })
      .run();

    const events: unknown[] = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (ev) => {
          events.push(ev);
        },
      }),
    );
    const result = answerProposal(
      { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir, hub: s.hub, user: s.user },
      { proposalId, teamId: s.team.id, decision: 'allow-once', decidedBy: s.user.id },
    );

    expect(result.status).toBe('executed');
    expect(s.db.select().from(project).where(eq(project.id, targetId)).get()).toBeUndefined();
    expect(existsSync(targetDir)).toBe(false);
    expect(existsSync(siblingDir)).toBe(true);
    expect(events).toEqual([
      expect.objectContaining({
        type: SSE_EVENT_TYPES.projectUpdated,
        projectId: targetId,
      }),
    ]);
  });

  test('project.delete proposal fails closed and emits no SSE when project is already missing', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = nowMs();
    const proposalId = 'prop-project-delete-missing';
    s.db
      .insert(actionProposal)
      .values({
        id: proposalId,
        teamId: s.team.id,
        actionId: 'project.delete',
        targetId: 'missing-project-id',
        inputJson: JSON.stringify({ projectId: 'missing-project-id' }),
        inputHash: 'hash-project-delete-missing',
        status: 'pending',
        expiresAt: now + 60_000,
        createdAt: now,
      })
      .run();

    const events: unknown[] = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (ev) => {
          events.push(ev);
        },
      }),
    );
    const result = answerProposal(
      { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir, hub: s.hub, user: s.user },
      { proposalId, teamId: s.team.id, decision: 'allow-once', decidedBy: s.user.id },
    );

    expect(result.status).toBe('failed');
    expect(events).toHaveLength(0);
  });

  test('deleteProjectInTx and finalizeProjectDelete clean up DB + disk idempotently', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const projectId = await postProject(s.app, 'Tx Delete Target');
    const memDir = join(s.dataDir, 'memory', 'teams', s.team.id, 'projects', projectId);
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'notes.md'), '# tx-target\n');

    const deps = { db: s.db, reposDir: s.reposDir, dataDir: s.dataDir };
    const removed = s.db.transaction((tx) => deleteProjectInTx(deps, tx, projectId), {
      behavior: 'immediate',
    });
    expect(removed).not.toBeNull();
    if (removed === null) throw new Error('expected removed project row');
    expect(removed.id).toBe(projectId);
    expect(removed.teamId).toBe(s.team.id);
    finalizeProjectDelete(deps, removed);

    expect(s.db.select().from(project).where(eq(project.id, projectId)).get()).toBeUndefined();
    expect(existsSync(memDir)).toBe(false);

    const second = s.db.transaction((tx) => deleteProjectInTx(deps, tx, projectId), {
      behavior: 'immediate',
    });
    expect(second).toBeNull();
    expect(deleteProject(deps, projectId)).toBe(false);
  });
});
