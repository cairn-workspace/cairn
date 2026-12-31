import { BRIEF_MARKER_END, PROJECT_INSTRUCTIONS_MAX, PROJECT_MEMORY_HEADING } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, test } from 'vitest';
import { agentMemory, project } from '../src/db/schema.js';
import {
  coordinatorRepositoryLabel,
  formatWorkspaceProjectsPromptSection,
  projectTurnContextTraced,
} from '../src/state/projects/project-instructions.js';
import { bootServer, req, type TestServer } from './helpers.js';

const RULES = 'Repository content is English. Never force push.';

let s: TestServer;

async function createProject(name: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await req(s.app, 'POST', '/api/projects', { name, ...body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

beforeEach(() => {
  s = bootServer();
});

describe('project instructions are stored on the project (D74 P1)', () => {
  test('PATCH sets them, GET returns them, a blank value clears them', async () => {
    const id = await createProject('rules');
    const set = await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ instructions: RULES });
    expect(await (await req(s.app, 'GET', '/api/projects')).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, instructions: RULES })]),
    );
    const renamed = await req(s.app, 'PATCH', `/api/projects/${id}`, { name: 'renamed' });
    expect(await renamed.json()).toMatchObject({ instructions: RULES });
    const cleared = await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: '   ' });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).not.toHaveProperty('instructions');
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBeNull();
  });

  test('instructions longer than the limit are refused and nothing changes', async () => {
    const id = await createProject('rules');
    await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    const res = await req(s.app, 'PATCH', `/api/projects/${id}`, {
      instructions: 'x'.repeat(PROJECT_INSTRUCTIONS_MAX + 1),
    });
    expect(res.status).toBe(400);
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBe(RULES);
  });
});

describe('instructions cannot break the worker brief (D74 P1)', () => {
  test('instructions containing a runtime marker are refused and nothing changes', async () => {
    const id = await createProject('rules');
    await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    const res = await req(s.app, 'PATCH', `/api/projects/${id}`, {
      instructions: `copied from CLAUDE.md\n${BRIEF_MARKER_END}`,
    });
    expect(res.status).toBe(400);
    expect(s.db.select().from(project).where(eq(project.id, id)).get()?.instructions).toBe(RULES);
  });
});

describe('projectTurnContextTraced', () => {
  test('returns null for null projectId, unknown projectId, or empty instructions without agentId', async () => {
    const id = await createProject('empty-proj');
    const teamId =
      s.db.select({ teamId: project.teamId }).from(project).where(eq(project.id, id)).get()
        ?.teamId ?? '';
    expect(
      projectTurnContextTraced(s.db, {
        teamId,
        agentId: 'agent-1',
        projectId: null,
      }),
    ).toBeNull();
    expect(
      projectTurnContextTraced(s.db, {
        teamId,
        agentId: 'agent-1',
        projectId: 'nonexistent-project',
      }),
    ).toBeNull();
    expect(
      projectTurnContextTraced(s.db, {
        teamId,
        agentId: null,
        projectId: id,
      }),
    ).toBeNull();
  });

  test('injects project instructions only and ignores legacy SQLite agent_memory rows (#8182)', async () => {
    const id = await createProject('alpha\nproject');
    const teamId =
      s.db.select({ teamId: project.teamId }).from(project).where(eq(project.id, id)).get()
        ?.teamId ?? '';
    await req(s.app, 'PATCH', `/api/projects/${id}`, { instructions: RULES });
    const now = Date.now();
    s.db
      .insert(agentMemory)
      .values([
        {
          id: 'mem-global-pad',
          agentId: 'agent-1',
          teamId,
          projectId: null,
          threadId: 'thr-1',
          layer: 'scratchpad',
          independent: false,
          title: 'Global Note',
          content: 'GLOBAL_SECRET_SHOULD_NOT_LEAK',
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'mem-proj-pad',
          agentId: 'agent-1',
          teamId,
          projectId: id,
          threadId: 'thr-1',
          layer: 'scratchpad',
          independent: false,
          title: 'Project Thread Note',
          content: 'PROJECT_THREAD_NOTE_BODY',
          createdAt: now + 1,
          updatedAt: now + 1,
        },
      ])
      .run();

    const noAgent = projectTurnContextTraced(s.db, {
      teamId,
      agentId: null,
      projectId: id,
      threadId: 'thr-1',
    });
    expect(noAgent).not.toBeNull();
    expect(noAgent?.text).toContain(RULES);
    expect(noAgent?.text).toContain('alpha project');
    expect(noAgent?.text).not.toContain(PROJECT_MEMORY_HEADING);
    expect(noAgent?.memoryIds).toEqual([]);
    expect(noAgent?.memoriesOmitted).toBe(0);

    const withThread = projectTurnContextTraced(s.db, {
      teamId,
      agentId: 'agent-1',
      projectId: id,
      threadId: 'thr-1',
    });
    expect(withThread).not.toBeNull();
    expect(withThread?.text).toContain(RULES);
    expect(withThread?.text).not.toContain(PROJECT_MEMORY_HEADING);
    expect(withThread?.text).not.toContain('PROJECT_THREAD_NOTE_BODY');
    expect(withThread?.text).not.toContain('GLOBAL_SECRET_SHOULD_NOT_LEAK');
    expect(withThread?.memoryIds).toEqual([]);
    expect(withThread?.memoriesOmitted).toBe(0);

    const withoutThread = projectTurnContextTraced(s.db, {
      teamId,
      agentId: 'agent-1',
      projectId: id,
    });
    expect(withoutThread?.memoryIds).toEqual([]);
    expect(withoutThread?.memoriesOmitted).toBe(0);
  });
});

describe('coordinatorRepositoryLabel & formatWorkspaceProjectsPromptSection', () => {
  test('shows github repo slug, hides localPath as local, and omits empty repo labels', () => {
    expect(
      coordinatorRepositoryLabel({
        repoKind: 'github',
        githubRepo: 'acme/api',
        baseBranch: 'main',
      }),
    ).toBe('acme/api');
    expect(
      coordinatorRepositoryLabel({
        repoKind: 'local',
        localPath: '/tmp/secret-owner-path/app',
        baseBranch: 'main',
      }),
    ).toBe('local');

    s.db
      .insert(project)
      .values([
        {
          id: 'proj-gh-pi',
          teamId: s.team.id,
          name: 'gh-app',
          repoKind: 'github',
          githubRepo: 'acme/gh-app',
        },
        {
          id: 'proj-local-pi',
          teamId: s.team.id,
          name: 'local-app',
          repoKind: 'local',
          localPath: '/tmp/secret-owner-path/local-app',
        },
        {
          id: 'proj-empty-pi',
          teamId: s.team.id,
          name: 'empty-app',
        },
      ])
      .run();

    const section = formatWorkspaceProjectsPromptSection(s.db, s.team.id, null);
    expect(section).toContain('- `gh-app` (acme/gh-app)');
    expect(section).toContain('- `local-app` (local)');
    expect(section).toContain('- `empty-app`\n');
    expect(section).not.toContain('/tmp/secret-owner-path');
  });
});
