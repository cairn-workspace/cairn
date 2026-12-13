import { describe, expect, test } from 'vitest';
import {
  type AgentProfileRecord,
  deleteAgentProfile,
  getAgentProfile,
  listAgentProfiles,
  updateAgentProfileById,
  upsertAgentProfile,
} from '../src/services/hierarchical-workers.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer } from './helpers.js';

describe('s158 P3: agent_profile CRUD, HTTP routes, and Coordinator MCP', () => {
  test('CRUD service creates, lists with role filter, gets by id/name, updates, and deletes', () => {
    const s = bootServer();
    const teamId = s.team.id;

    const workerId = upsertAgentProfile(s.db, {
      teamId,
      name: 'codex-fast',
      runtime: 'codex',
      model: 'gpt-5.4-mini',
      effort: 'medium',
      accountId: null,
      notes: 'Prefer concise diffs',
      roles: ['worker', 'helper'],
      meteredApproved: true,
    });

    upsertAgentProfile(s.db, {
      teamId,
      name: 'claude-helper',
      runtime: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      accountId: null,
      notes: 'Lead helper',
      roles: ['helper'],
      meteredApproved: false,
    });

    const all = listAgentProfiles(s.db, teamId);
    expect(all.map((p) => p.name)).toEqual(['claude-helper', 'codex-fast']);

    const workers = listAgentProfiles(s.db, teamId, 'worker');
    expect(workers.map((p) => p.name)).toEqual(['codex-fast']);

    expect(getAgentProfile(s.db, teamId, workerId)?.name).toBe('codex-fast');
    expect(getAgentProfile(s.db, teamId, 'codex-fast')?.id).toBe(workerId);
    expect(getAgentProfile(s.db, teamId, 'missing')).toBeNull();

    const updated = updateAgentProfileById(s.db, teamId, workerId, {
      model: 'gpt-5.4',
      notes: 'Updated worker notes',
      roles: ['worker'],
      meteredApproved: false,
    });
    expect(updated?.model).toBe('gpt-5.4');
    expect(updated?.notes).toBe('Updated worker notes');
    expect(updated?.roles).toEqual(['worker']);
    expect(updated?.meteredApproved).toBe(false);

    expect(deleteAgentProfile(s.db, teamId, workerId)).toBe(true);
    expect(deleteAgentProfile(s.db, teamId, workerId)).toBe(false);
    expect(getAgentProfile(s.db, teamId, workerId)).toBeNull();
  });

  test('HTTP routes support GET/POST/PUT/DELETE /api/teams/:teamId/agent-profiles', async () => {
    const s = bootServer();
    const teamId = s.team.id;

    const createRes = await s.app.request(`/api/teams/${teamId}/agent-profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'worker-alpha',
        runtime: 'codex',
        model: 'gpt-5.4',
        notes: 'Run targeted vitest suites',
        roles: ['worker'],
        meteredApproved: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { profile: AgentProfileRecord };
    expect(created.profile.name).toBe('worker-alpha');
    expect(created.profile.roles).toEqual(['worker']);

    const listRes = await s.app.request(`/api/teams/${teamId}/agent-profiles?role=worker`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { profiles: AgentProfileRecord[] };
    expect(listed.profiles).toHaveLength(1);
    expect(listed.profiles[0]?.id).toBe(created.profile.id);

    const updateRes = await s.app.request(
      `/api/teams/${teamId}/agent-profiles/${created.profile.id}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.4-pro',
          roles: ['worker', 'helper'],
        }),
      },
    );
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { profile: AgentProfileRecord };
    expect(updated.profile.model).toBe('gpt-5.4-pro');
    expect(updated.profile.roles).toEqual(['worker', 'helper']);

    const missingPut = await s.app.request(`/api/teams/${teamId}/agent-profiles/missing-id`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4' }),
    });
    expect(missingPut.status).toBe(404);

    const deleteRes = await s.app.request(
      `/api/teams/${teamId}/agent-profiles/${created.profile.id}`,
      { method: 'DELETE' },
    );
    expect(deleteRes.status).toBe(200);

    const missingDelete = await s.app.request(
      `/api/teams/${teamId}/agent-profiles/${created.profile.id}`,
      { method: 'DELETE' },
    );
    expect(missingDelete.status).toBe(404);
  });

  test('Coordinator MCP exposes list_profiles and validates profile on dispatch_task', async () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).toContain('list_profiles');

    const s = bootServer();
    const teamId = s.team.id;
    upsertAgentProfile(s.db, {
      teamId,
      name: 'helper-only',
      runtime: 'claude',
      model: 'claude-opus-4-6',
      roles: ['helper'],
    });
    upsertAgentProfile(s.db, {
      teamId,
      name: 'worker-codex',
      runtime: 'codex',
      model: 'gpt-5.4',
      notes: 'Keep patches surgical.',
      roles: ['worker'],
    });

    const store = new OarStreamStore({ db: s.db, streamsDir: `${s.ctx.dataDir}/streams` });
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId,
      sessionId: 'coord-sess-1',
      attachmentsDir: s.ctx.attachmentsDir,
    });

    const listTool = tools.find((tool) => tool.name === 'list_profiles');
    const dispatchTool = tools.find((tool) => tool.name === 'dispatch_task');
    expect(listTool).toBeDefined();
    expect(dispatchTool).toBeDefined();

    const allResult = (await listTool?.invoke({})) as { profiles: AgentProfileRecord[] };
    expect(allResult.profiles).toHaveLength(2);

    const workerResult = (await listTool?.invoke({ role: 'worker' })) as {
      profiles: AgentProfileRecord[];
    };
    expect(workerResult.profiles.map((p) => p.name)).toEqual(['worker-codex']);

    await expect(
      dispatchTool?.invoke({ prompt: 'Fix test', profile: 'does-not-exist' }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      dispatchTool?.invoke({ prompt: 'Fix test', profile: 'helper-only' }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
