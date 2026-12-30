import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chief, chiefThread, coordinatorInput, project } from '../src/db/schema.js';
import { bootServer, insertMachine, req } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

function seedProjectWithPendingTurn(
  s: ReturnType<typeof bootServer>,
  opts: { projectId: string; threadId: string; pendingInputId?: string },
) {
  const now = Date.now();
  s.db
    .insert(project)
    .values({ id: opts.projectId, teamId: s.team.id, name: `Project ${opts.projectId}` })
    .run();
  const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
  const chiefId = chiefRow?.id ?? `chief-${s.team.id}`;
  if (chiefRow === undefined) {
    s.db
      .insert(chief)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        lastTurnAt: null,
        createdAt: now,
      })
      .run();
  }
  s.db
    .insert(chiefThread)
    .values({
      id: opts.threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: opts.projectId,
      title: `Channel ${opts.projectId}`,
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
    })
    .run();

  if (opts.pendingInputId !== undefined) {
    s.db
      .insert(coordinatorInput)
      .values({
        id: opts.pendingInputId,
        threadId: opts.threadId,
        stepId: opts.pendingInputId,
        kind: 'initial',
        state: 'pending',
        ownerMessageIds: [],
        content: 'pending turn',
        createdAt: now - 100,
      })
      .run();
  }
}

function inputState(s: ReturnType<typeof bootServer>, id: string) {
  return s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, id)).get()?.state;
}

describe('archiving a project stops its queued chief turns', () => {
  test('POST /api/projects/:id/archive stops pending chief turns', async () => {
    const s = bootServer();
    seedProjectWithPendingTurn(s, {
      projectId: 'proj-live',
      threadId: 'thread-live',
      pendingInputId: 'input-live-pending',
    });

    const liveRes = await req(s.app, 'POST', '/api/projects/proj-live/archive');
    expect(liveRes.status).toBe(200);
    expect(inputState(s, 'input-live-pending')).toBe('released');
    s.dispose();
  });

  test('Coordinator archive_project tool stops project chief turns without stopping the global thread', async () => {
    const s = bootServer();
    insertMachine(s);
    seedProjectWithPendingTurn(s, {
      projectId: 'proj-tool',
      threadId: 'thread-proj-tool',
      pendingInputId: 'input-proj-pending',
    });
    const chiefId = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get()!.id;
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-global',
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Coordinator',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastTurnAt: null,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: Date.now(),
        pendingSessionResumeAt: null,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: null,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'input-global-pending',
        threadId: 'thread-global',
        stepId: 'input-global-pending',
        kind: 'initial',
        state: 'pending',
        ownerMessageIds: [],
        content: 'global turn',
        createdAt: Date.now(),
      })
      .run();

    const result = await testCoordinatorMcpTool(s, 'archive_project', {
      threadId: 'thread-global',
      projectId: null,
      sessionId: 'coord-session-project-archive-stop',
    }).invoke({ projectId: 'proj-tool' });
    expect(result).toMatchObject({ status: 'executed' });
    expect(inputState(s, 'input-proj-pending')).toBe('released');
    expect(inputState(s, 'input-global-pending')).toBe('pending');
    s.dispose();
  });
});
