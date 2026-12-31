import { CAIRN_API_OPS, DEFAULT_AGENT_TOOL_GROUPS } from '@cairn/shared/client-api';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { actionProposal, machine, project, provider, secret } from '../src/db/schema.js';
import { createSecret } from '../src/integrations/secrets.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  dispatchAgentToolOp,
  updateAgentToolGroups,
} from '../src/runtime/coordinator/agent-settings-control-plane.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { defaultAppendSystemPromptLoader } from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';
import { bootServer, req } from './helpers.js';

const servers: Array<ReturnType<typeof bootServer>> = [];

function startServer() {
  const server = bootServer();
  servers.push(server);
  return server;
}

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.dispose();
  }
});

describe('agent settings control plane', () => {
  test('GET and PATCH /api/teams/:id/settings/agent-tools persist toggles and policySummary', async () => {
    const s = startServer();
    const initialRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/settings/agent-tools`);
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as {
      groups: Record<string, boolean>;
      policySummary: {
        groupCounts: Record<string, number>;
        riskCounts: Record<string, number>;
        blockedOps: string[];
      };
    };
    expect(initial.groups).toEqual(DEFAULT_AGENT_TOOL_GROUPS);
    expect(initial.policySummary.blockedOps).toContain('chief.answer-secret');
    expect(initial.policySummary.blockedOps).toContain('chief.answer-code');
    expect(initial.policySummary.blockedOps).not.toContain('todos.resume');

    const patchRes = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/settings/agent-tools`, {
      groups: { 'switch-runtime': false },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as typeof initial;
    expect(patched.groups).toEqual({
      'read-settings': true,
      'switch-runtime': false,
      'workspace-ops': true,
      'confirm-actions': true,
    });
    expect(patched.policySummary.blockedOps).toContain('todos.resume');

    const reloadRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/settings/agent-tools`);
    expect(reloadRes.status).toBe(200);
    expect((await reloadRes.json()) as typeof initial).toEqual(patched);

    const invalidRes = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/settings/agent-tools`, {
      groups: { 'unknown-group': false },
    });
    expect(invalidRes.status).toBe(400);
  });

  test('GET /api/teams/:id/settings/agent-snapshot is desensitized and leaks zero secrets', async () => {
    const s = startServer();
    const rawApiKey = 'sk-super-secret-provider-key-999999';
    const rawSecretVal = 'ghp_super_secret_token_888888';

    createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'GITHUB_TOKEN',
        value: rawSecretVal,
        description: 'test token',
      },
    );

    const now = nowMs();
    s.db
      .insert(provider)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'openai',
        label: 'OpenAI Test',
        baseUrl: 'https://api.openai.example/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [],
        apiKeyCipher: s.secretBox.seal(rawApiKey),
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    s.db
      .insert(machine)
      .values({
        id: 'mach-local-1',
        teamId: s.team.id,
        name: 'dev-macbook',
        online: true,
        kind: 'local',
        acceptsAutoDispatch: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-primary',
              accounts: [
                {
                  id: 'acct-primary',
                  label: 'Primary',
                  identity: 'owner@example.com',
                  state: 'signed-in',
                  paused: false,
                  plan: 'pro',
                  usage: {
                    updatedAt: now,
                    windows: [
                      { name: '5h', usedPercent: 32, resetsAt: '2026-12-26T00:00:00.000Z' },
                    ],
                  },
                },
                {
                  id: 'acct-backup',
                  label: 'Backup',
                  identity: 'backup@example.com',
                  state: 'limited',
                  paused: true,
                  plan: 'max',
                  usage: {
                    updatedAt: now,
                    windows: [{ name: '5h', usedPercent: 100 }],
                  },
                },
              ],
            },
          },
        },
      })
      .run();

    s.db
      .insert(project)
      .values({
        id: 'proj-snap-1',
        teamId: s.team.id,
        name: 'cairn-demo',
        description: 'Demo project',
        repoKind: 'github',
        githubRepo: 'org/cairn-demo',
        localPath: '/secret/host/path/never-leak',
        baseBranch: 'main',
        shipInstruction: 'Squash merge after green CI',
        autonomy: { landingMode: 'main' },
      })
      .run();

    const secretRows = s.db.select().from(secret).where(eq(secret.teamId, s.team.id)).all();
    expect(secretRows.length).toBeGreaterThan(0);

    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/settings/agent-snapshot`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(rawApiKey);
    expect(text).not.toContain(rawSecretVal);
    expect(text).not.toContain('apiKeyCipher');
    expect(text).not.toContain('sk-...9999');
    expect(text).not.toContain('tokenHash');
    expect(text).not.toContain('/secret/host/path/never-leak');

    const snapshot = JSON.parse(text) as {
      activeAccount: { label: string; vendor: string; machineName: string } | null;
      providers: Array<{ providerId: string; hasKey: boolean }>;
      projects: Array<{
        id: string;
        name: string;
        baseBranch: string | null;
        shipInstruction: string | null;
        landingMode: string;
        archived: boolean;
      }>;
      machines: Array<{
        id: string;
        accountPools: Array<{ vendor: string; accountCount: number; backupCount: number }>;
      }>;
      quotaSummary: { totalAccounts: number; limitedAccounts: number; pausedAccounts: number };
    };
    expect(snapshot.activeAccount).toMatchObject({
      vendor: 'claude',
      label: 'owner@example.com',
      machineName: 'dev-macbook',
    });
    expect(snapshot.providers.some((p) => p.providerId === 'openai' && p.hasKey === true)).toBe(
      true,
    );
    expect(snapshot.projects).toContainEqual(
      expect.objectContaining({
        id: 'proj-snap-1',
        name: 'cairn-demo',
        baseBranch: 'main',
        shipInstruction: 'Squash merge after green CI',
        landingMode: 'main',
        archived: false,
      }),
    );
    expect(snapshot.quotaSummary.totalAccounts).toBe(2);
    expect(snapshot.quotaSummary.limitedAccounts).toBe(1);
    expect(snapshot.quotaSummary.pausedAccounts).toBe(1);
    expect(snapshot.machines[0]?.accountPools[0]).toMatchObject({
      vendor: 'claude',
      accountCount: 2,
      backupCount: 1,
    });
  });

  test('runtime identity helper is 1-line and prompt-cache-safe in defaultAppendSystemPromptLoader', async () => {
    const s = startServer();
    s.db
      .insert(machine)
      .values({
        id: 'mach-cache-1',
        teamId: s.team.id,
        name: 'studio-mini',
        online: true,
        kind: 'local',
        acceptsAutoDispatch: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-1',
              accounts: [
                {
                  id: 'acct-1',
                  label: 'Studio Account',
                  identity: 'studio@example.com',
                  state: 'signed-in',
                  paused: false,
                  usage: { updatedAt: nowMs(), windows: [{ name: '5h', usedPercent: 47 }] },
                },
              ],
            },
          },
        },
      })
      .run();

    const loader = defaultAppendSystemPromptLoader(s.db);
    const first = await loader({
      teamId: s.team.id,
      threadId: 'thread-1',
      projectId: null,
      runtime: 'claude',
    });
    const second = await loader({
      teamId: s.team.id,
      threadId: 'thread-1',
      projectId: null,
      runtime: 'claude',
    });
    expect(first).not.toContain(
      'Current runtime: harness=claude machine=studio-mini activeAccount=studio@example.com',
    );
    expect(second).toBe(first);
  });

  test('get_runtime_and_quota replaces legacy tools, respects read-settings toggle, and omits forbid ops', async () => {
    const s = startServer();
    const deps = {
      db: s.db,
      teamId: s.team.id,
      sessionId: 'sess-1',
      threadId: 'thread-1',
      projectId: null,
      store: {} as never,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      attachmentsDir: s.attachmentsDir,
    };

    const allMcpTools = buildCoordinatorMcpTools(deps);
    const names = allMcpTools.map((t) => t.name);
    expect(names).toContain('get_runtime_and_quota');
    expect(names).not.toContain('get_runtime_info');
    expect(names).not.toContain('get_settings_snapshot');

    const forbiddenIds = CAIRN_API_OPS.filter((op) => op.agentPolicy.risk === 'forbid').map(
      (op) => op.id,
    );
    for (const id of forbiddenIds) {
      expect(allMcpTools.some((tool) => tool.name === id)).toBe(false);
    }

    const runtimeQuotaTool = allMcpTools.find((t) => t.name === 'get_runtime_and_quota');
    expect(runtimeQuotaTool).toBeDefined();
    const enabledResult = (await runtimeQuotaTool?.invoke({})) as Record<string, unknown>;
    expect(enabledResult.settingsReadAllowed).toBe(true);
    expect(enabledResult).toHaveProperty('runtime');
    expect(enabledResult).toHaveProperty('activeAccount');
    expect(enabledResult).toHaveProperty('machines');
    expect(enabledResult).toHaveProperty('quotaSummary');
    expect(enabledResult).toHaveProperty('projects');

    updateAgentToolGroups(s.db, s.team.id, { 'read-settings': false });
    const disabledResult = (await runtimeQuotaTool?.invoke({})) as Record<string, unknown>;
    expect(disabledResult.settingsReadAllowed).toBe(false);
    expect(disabledResult).toHaveProperty('runtime');
    expect(disabledResult).toHaveProperty('activeAccount');
    expect(disabledResult).not.toHaveProperty('machines');
    expect(disabledResult).not.toHaveProperty('quotaSummary');
    expect(disabledResult).not.toHaveProperty('projects');
  });

  test('dispatchAgentToolOp enforces 403 on forbid and disabled groups and routes confirm to action proposals', () => {
    const s = startServer();

    expect(() =>
      dispatchAgentToolOp({ db: s.db, teamId: s.team.id }, { opId: 'chief.answer-secret' }),
    ).toThrowError(HttpError);
    try {
      dispatchAgentToolOp({ db: s.db, teamId: s.team.id }, { opId: 'chief.answer-secret' });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      expect((err as HttpError).reason).toBe('forbidden_op');
    }

    expect(dispatchAgentToolOp({ db: s.db, teamId: s.team.id }, { opId: 'todos.resume' })).toEqual({
      status: 'allowed',
      opId: 'todos.resume',
    });

    updateAgentToolGroups(s.db, s.team.id, { 'switch-runtime': false });
    try {
      dispatchAgentToolOp({ db: s.db, teamId: s.team.id }, { opId: 'todos.resume' });
      expect.unreachable('should have thrown 403');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      expect((err as HttpError).reason).toBe('group_disabled');
    }

    const proposal = dispatchAgentToolOp(
      { db: s.db, teamId: s.team.id, threadId: 'chief-confirm-1' },
      { opId: 'todos.delete', args: { targetId: 'todo-123' } },
    );
    expect(proposal.status).toBe('pending_confirmation');
    if (proposal.status === 'pending_confirmation') {
      const stored = s.db
        .select()
        .from(actionProposal)
        .where(eq(actionProposal.id, proposal.proposalId))
        .get();
      expect(stored?.actionId).toBe('todos.delete');
      expect(stored?.status).toBe('pending');
      expect(stored?.targetId).toBe('todo-123');
    }

    try {
      dispatchAgentToolOp({ db: s.db, teamId: s.team.id }, { opId: 'todos.delete' });
      expect.unreachable('should have thrown 403 without threadId');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      expect((err as HttpError).reason).toBe('requires_confirmation');
    }
  });
});
