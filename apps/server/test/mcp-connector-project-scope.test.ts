import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { project, team } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

describe('MCP connector project scope validation (#5637)', () => {
  test('POST and PATCH reject nonexistent and cross-team projectId with 404, while archived project returns 409', async () => {
    const server = bootServer();
    onTestFinished(() => server.dispose());
    const teamId = server.team.id;
    const now = Date.now();
    const projectId = 'proj_valid_5637';
    server.db
      .insert(project)
      .values({
        id: projectId,
        teamId,
        name: 'Valid Project',
        repoKind: 'local',
        baseBranch: 'main',
      })
      .run();

    const postMissing = await req(server.app, 'POST', `/api/teams/${teamId}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'qa-orphan-post',
      label: 'QA Orphan Post',
      command: 'node',
      args: ['-v'],
      scope: 'project',
      projectId: 'proj_does_not_exist_99999',
    });
    expect(postMissing.status).toBe(404);

    const postGlobal = await req(server.app, 'POST', `/api/teams/${teamId}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'qa-global-for-patch',
      label: 'QA Global',
      command: 'node',
      args: ['-v'],
      scope: 'global',
    });
    expect(postGlobal.status).toBe(201);
    const created = (await postGlobal.json()) as { id: string };

    const patchMissing = await req(
      server.app,
      'PATCH',
      `/api/teams/${teamId}/mcp-connectors/${created.id}`,
      {
        scope: 'project',
        projectId: 'proj_does_not_exist_99999',
      },
    );
    expect(patchMissing.status).toBe(404);

    const otherTeamId = 'team_other_5637';
    const otherProjectId = 'proj_other_5637';
    server.db.insert(team).values({ id: otherTeamId, name: 'Other Team', createdAt: now }).run();
    server.db
      .insert(project)
      .values({
        id: otherProjectId,
        teamId: otherTeamId,
        name: 'Other Project',
        repoKind: 'local',
        baseBranch: 'main',
      })
      .run();

    const postCrossTeam = await req(server.app, 'POST', `/api/teams/${teamId}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'qa-cross-team-post',
      label: 'QA Cross Team',
      command: 'node',
      args: ['-v'],
      scope: 'project',
      projectId: otherProjectId,
    });
    expect(postCrossTeam.status).toBe(404);

    const patchCrossTeam = await req(
      server.app,
      'PATCH',
      `/api/teams/${teamId}/mcp-connectors/${created.id}`,
      {
        scope: 'project',
        projectId: otherProjectId,
      },
    );
    expect(patchCrossTeam.status).toBe(404);

    const postValid = await req(server.app, 'POST', `/api/teams/${teamId}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'qa-valid-project-mcp',
      label: 'QA Valid',
      command: 'node',
      args: ['-v'],
      scope: 'project',
      projectId,
    });
    expect(postValid.status).toBe(201);

    server.db.update(project).set({ archivedAt: now }).where(eq(project.id, projectId)).run();

    const postArchived = await req(server.app, 'POST', `/api/teams/${teamId}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'qa-archived-project-mcp',
      label: 'QA Archived',
      command: 'node',
      args: ['-v'],
      scope: 'project',
      projectId,
    });
    expect(postArchived.status).toBe(409);
  });
});
