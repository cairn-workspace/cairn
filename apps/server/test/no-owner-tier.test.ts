import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_AUTH_HEADER, chiefIdFormat, connectorActionId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chief,
  chiefThread,
  computer,
  feedbackReport,
  machine,
  project as projectTable,
  team as teamTable,
  user as userTable,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { answerProposal, proposalById } from '../src/services/actions/action-proposals.js';
import { proposeAction } from '../src/services/actions/proposal-store.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { BrowserScreenGateway } from '../src/services/machines/browser-screen.js';
import { BROWSER_SECRET_AUTHORIZE_ACTION } from '../src/services/machines/browser-vault.js';
import { createPairedDevice } from '../src/services/machines/paired-devices.js';
import { bootServer, type TestServer } from './helpers.js';

const AUTH_TOKEN = 's96-no-owner-tier-auth-token-0123456789abcdef';
const PAGE = { 'sec-fetch-site': 'same-origin' };

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function call(
  s: TestServer,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

function addSecondMember(s: TestServer, id = 'member-2'): void {
  s.db.insert(userTable).values({ id, displayName: 'Second Member' }).run();
  s.ctx.user = { ...s.ctx.user, id, displayName: 'Second Member' };
}

describe('s96: one access level for every signed-in member and paired device of a team', () => {
  test('second member and paired device get the same access as the first user on former owner-only routes', async () => {
    vi.stubEnv('CAIRN_FEEDBACK_ENDPOINT', '');
    const s = bootServer({
      authToken: AUTH_TOKEN,
      providerTestFetch: async () =>
        new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    cleanups.push(() => s.dispose());

    const missingLocalDir = join(tempDir('s96-missing-'), 'does-not-exist');
    const realLocalDir = tempDir('s96-local-');
    writeFileSync(join(realLocalDir, 'README.md'), '# local');

    s.db
      .insert(projectTable)
      .values([
        {
          id: 'proj-local-missing',
          name: 'Local Missing',
          teamId: s.team.id,
          repoKind: 'local',
          localPath: missingLocalDir,
        },
        {
          id: 'proj-local-ok',
          name: 'Local Ok',
          teamId: s.team.id,
          repoKind: 'local',
          localPath: realLocalDir,
        },
      ])
      .run();

    s.db
      .insert(machine)
      .values({
        id: 'runner-1',
        teamId: s.team.id,
        name: 'runner-1',
        tokenHash: hashCredential('runner-1-token'),
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          machineTools: [
            {
              name: 'browser_navigate',
              description: 'Navigate browser',
              inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
              ready: true,
            },
          ],
        },
      })
      .run();

    createSecret(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, name: 'ENV_VISIBLE', value: 'plain-env-val', kind: 'env' },
    );

    const logsDir = join(s.ctx.homeDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'server.log'), 'diagnostic-line-from-server\n');

    const paired = createPairedDevice(s.db, { teamId: s.team.id, name: 'Second Laptop' });
    const ownerHeaders = { authorization: `Bearer ${AUTH_TOKEN}`, ...PAGE };
    const deviceHeaders = { authorization: `Bearer ${paired.token}`, ...PAGE };

    // Swap active user to a second member (not the first row in user table)
    addSecondMember(s, 'member-2');

    for (const [label, headers] of [
      ['second-member', ownerHeaders],
      ['paired-device', deviceHeaders],
    ] as const) {
      const localApiGet = await call(s, 'GET', '/api/local-api', headers);
      expect(localApiGet.status, `${label} GET /api/local-api`).toBe(200);

      // 2. Project local paths & former owner-session routes
      const projectsRes = await call(s, 'GET', `/api/projects?teamId=${s.team.id}`, headers);
      expect(projectsRes.status, `${label} GET /api/projects`).toBe(200);
      const projects = (await projectsRes.json()) as Array<{ id: string; localPath?: string }>;
      expect(
        projects.find((p) => p.id === 'proj-local-ok')?.localPath,
        `${label} localPath in /api/projects`,
      ).toBe(realLocalDir);

      const bootstrapRes = await call(s, 'GET', `/api/bootstrap?teamId=${s.team.id}`, headers);
      expect(bootstrapRes.status, `${label} GET /api/bootstrap`).toBe(200);
      const bootstrap = (await bootstrapRes.json()) as {
        projects: Array<{ id: string; localPath?: string }>;
        providers: { canTestConnection?: boolean };
      };
      expect(
        bootstrap.projects.find((p) => p.id === 'proj-local-ok')?.localPath,
        `${label} localPath in /api/bootstrap`,
      ).toBe(realLocalDir);
      expect(bootstrap.providers.canTestConnection, `${label} bootstrap canTestConnection`).toBe(
        true,
      );

      const missingFiles = await call(s, 'GET', '/api/projects/proj-local-missing/files', headers);
      expect(missingFiles.status, `${label} missing local files`).toBe(404);
      expect(((await missingFiles.json()) as { error?: string }).error).toContain(missingLocalDir);

      const createLocal = await call(s, 'POST', '/api/projects', headers, {
        name: `Local-${label}`,
        kind: 'local',
        localPath: realLocalDir,
        localMachineId: 'runner-1',
      });
      expect(createLocal.status, `${label} POST /api/projects local`).toBe(201);
      expect(((await createLocal.json()) as { localPath?: string }).localPath).toBe(realLocalDir);

      expect(
        (await call(s, 'GET', '/api/actions/journal', headers)).status,
        `${label} /api/actions/journal`,
      ).toBe(200);
      expect(
        (await call(s, 'GET', '/api/actions/proposals', headers)).status,
        `${label} /api/actions/proposals`,
      ).toBe(200);

      const repoInstr = await call(
        s,
        'GET',
        '/api/projects/proj-local-missing/repo-instructions',
        headers,
      );
      expect(repoInstr.status, `${label} project repo-instructions`).toBe(200);
      expect(((await repoInstr.json()) as { files: unknown[] }).files).toEqual([]);

      // 4. Remote logs (/api/feedback includeLogs)
      const fbRes = await call(s, 'POST', '/api/feedback', headers, {
        message: `feedback from ${label}`,
        includeLogs: true,
      });
      expect(fbRes.status, `${label} POST /api/feedback`).toBe(201);
      const fbJson = (await fbRes.json()) as { reportId?: string; status?: string };
      expect(fbJson.reportId, `${label} feedback reportId`).toBeTruthy();
      const row = s.db
        .select()
        .from(feedbackReport)
        .where(eq(feedbackReport.id, fbJson.reportId as string))
        .get();
      expect(row?.payload.message, `${label} feedback persisted message`).toBe(
        `feedback from ${label}`,
      );
      expect(row?.payload.logs, `${label} feedback includes logs`).toContain(
        'diagnostic-line-from-server',
      );

      // 5. Team page write (PUT /api/teams/:id/top-models)
      const topModels = await call(s, 'PUT', `/api/teams/${s.team.id}/top-models`, headers, {
        models: [],
      });
      expect(topModels.status, `${label} PUT top-models`).toBe(200);

      // 6. Sign-in password setting + OAR routes + machine reclaimable
      const pwState = await call(s, 'GET', '/api/remote/sign-in-password', headers);
      expect(pwState.status, `${label} GET sign-in-password`).toBe(200);
      expect(await pwState.json()).toMatchObject({ available: true });

      const oarRuntimes = await call(s, 'GET', '/api/oar/runtimes/antigravity', headers);
      expect(oarRuntimes.status, `${label} GET /api/oar/runtimes/antigravity`).toBe(200);

      const oarSessions = await call(s, 'GET', '/api/oar/sessions', headers);
      expect(oarSessions.status, `${label} GET /api/oar/sessions`).toBe(200);

      const reclaimable = await call(
        s,
        'GET',
        '/api/machines/runner-1/workspaces/reclaimable',
        headers,
      );
      expect(reclaimable.status, `${label} GET reclaimable`).toBe(200);

      // 7. Resources owner routes
      const providersRes = await call(s, 'GET', `/api/teams/${s.team.id}/providers`, headers);
      expect(providersRes.status).toBe(200);
      expect(
        ((await providersRes.json()) as { canTestConnection?: boolean }).canTestConnection,
        `${label} providers canTestConnection`,
      ).toBe(true);

      const setDefault = await call(s, 'PATCH', '/api/machines/runner-1', headers, {
        isDefault: true,
      });
      expect(setDefault.status, `${label} PATCH machine isDefault`).toBe(200);

      const secretsRes = await call(s, 'GET', `/api/teams/${s.team.id}/secrets`, headers);
      expect(secretsRes.status).toBe(200);
      const secrets = (await secretsRes.json()) as Array<{ name: string; value?: string }>;
      expect(
        secrets.find((row) => row.name === 'ENV_VISIBLE')?.value,
        `${label} env secret value`,
      ).toBe('plain-env-val');

      const probe = await call(
        s,
        'POST',
        `/api/teams/${s.team.id}/providers/probe-models`,
        headers,
        {
          providerId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test-probe-key',
        },
      );
      expect(probe.status, `${label} probe-models`).not.toBe(403);

      const runtimeCheck = await call(
        s,
        'POST',
        `/api/teams/${s.team.id}/providers/runtimes/check-updates`,
        headers,
        {},
      );
      expect(runtimeCheck.status, `${label} runtimes check-updates`).not.toBe(403);

      const secretReq = await call(
        s,
        'POST',
        `/api/teams/${s.team.id}/secret-requests`,
        headers,
        {},
      );
      expect(secretReq.status, `${label} secret-requests`).not.toBe(403);

      const codeReq = await call(s, 'POST', `/api/teams/${s.team.id}/code-requests`, headers, {});
      expect(codeReq.status, `${label} code-requests`).not.toBe(403);

      const composioKey = await call(
        s,
        'DELETE',
        `/api/teams/${s.team.id}/mcp-connectors/composio/key`,
        headers,
      );
      expect(composioKey.status, `${label} composio key delete`).toBe(204);
    }
  });

  test('a team member sees, opens, controls, and sends browser-actions on another member runner browser', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    const firstUserId = s.user.id;
    const firstChief = chiefIdFormat(firstUserId, s.team.id);
    s.db
      .insert(chief)
      .values({ id: firstChief, userId: firstUserId, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(machine)
      .values({
        id: 'browser-runner',
        teamId: s.team.id,
        name: 'Shared Runner',
        tokenHash: hashCredential('runner-token'),
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          machineTools: [
            {
              name: 'browser_navigate',
              description: 'Navigate browser',
              inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
              ready: true,
            },
          ],
        },
      })
      .run();
    s.db
      .insert(computer)
      .values({
        id: 'shared-browser',
        teamId: s.team.id,
        machineId: 'browser-runner',
        kind: 'browser',
        scopeKey: `browser:${firstChief}`,
        providerRef: 'agent-browser',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const disconnect = s.machineHub.subscribeMachine(s.team.id, 'browser-runner', () => {});
    cleanups.push(disconnect);

    const gateway = new BrowserScreenGateway({
      db: s.db,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
    });
    cleanups.push(() => gateway.close());

    // Switch caller to a second member of the same team
    addSecondMember(s, 'other-member');

    // 1. Sees it in GET /api/computers
    const listRes = await call(s, 'GET', '/api/computers', {});
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { computers: Array<{ id: string }> };
    expect(listed.computers.map((c) => c.id)).toContain('shared-browser');

    // 2. Opens view and acquires control via gateway and HTTP routes
    expect(
      gateway.open(s.team.id, 'other-member', 'shared-browser', { kind: 'view' }),
    ).toBeTruthy();
    const lease = gateway.acquireControl(s.team.id, 'other-member', 'shared-browser');
    expect(lease.leaseId).toBeTruthy();
    expect(
      gateway.open(s.team.id, 'other-member', 'shared-browser', {
        kind: 'control',
        leaseId: lease.leaseId,
      }),
    ).toBeTruthy();

    const screenRes = await call(
      s,
      'POST',
      `/api/teams/${s.team.id}/computers/shared-browser/screen`,
      {},
      { kind: 'view' },
    );
    expect(screenRes.status).toBe(201);

    const controlRes = await call(
      s,
      'POST',
      `/api/teams/${s.team.id}/computers/shared-browser/control`,
      {},
      {},
    );
    expect(controlRes.status).toBe(201);
    const controlBody = (await controlRes.json()) as { leaseId: string };

    // 3. Sends browser-action
    const actionRes = await call(
      s,
      'POST',
      `/api/teams/${s.team.id}/computers/shared-browser/browser-action`,
      {},
      { action: 'reload' },
    );
    expect(actionRes.status).toBe(200);

    const clipRes = await call(
      s,
      'POST',
      `/api/teams/${s.team.id}/computers/shared-browser/clipboard`,
      {},
      { leaseId: controlBody.leaseId, text: 'hello' },
    );
    expect(clipRes.status).toBe(200);
  });

  test('a user of another team is still refused (403/404) on the same rows', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    s.db.insert(teamTable).values({ id: 'team-b', name: 'Team B', createdAt: 1 }).run();
    s.db
      .insert(projectTable)
      .values({ id: 'team-b-proj', name: 'B Proj', teamId: 'team-b', repoKind: 'hosted' })
      .run();
    s.db
      .insert(machine)
      .values({
        id: 'team-b-runner',
        teamId: 'team-b',
        name: 'Runner B',
        tokenHash: hashCredential('runner-b-token'),
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          machineTools: [
            {
              name: 'browser_navigate',
              description: 'Navigate browser',
              inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
              ready: true,
            },
          ],
        },
      })
      .run();
    s.db
      .insert(computer)
      .values({
        id: 'team-b-browser',
        teamId: 'team-b',
        machineId: 'team-b-runner',
        kind: 'browser',
        scopeKey: `browser:${s.user.id}`,
        providerRef: 'agent-browser',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const disconnect = s.machineHub.subscribeMachine('team-b', 'team-b-runner', () => {});
    cleanups.push(disconnect);

    const gateway = new BrowserScreenGateway({
      db: s.db,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
    });
    cleanups.push(() => gateway.close());

    // Team A cannot see Team B's browser in /api/computers
    const listRes = await call(s, 'GET', '/api/computers', {});
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { computers: Array<{ id: string }> };
    expect(listed.computers.map((c) => c.id)).not.toContain('team-b-browser');

    // Team A cannot open, control, or act on Team B's browser
    expect(() => gateway.open(s.team.id, s.user.id, 'team-b-browser', { kind: 'view' })).toThrow(
      expect.objectContaining({ status: 404 }),
    );
    expect(() => gateway.acquireControl(s.team.id, s.user.id, 'team-b-browser')).toThrow(
      expect.objectContaining({ status: 404 }),
    );
    expect(
      (
        await call(
          s,
          'POST',
          `/api/teams/${s.team.id}/computers/team-b-browser/browser-action`,
          {},
          { action: 'reload' },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          s,
          'POST',
          '/api/teams/team-b/computers/team-b-browser/browser-action',
          {},
          { action: 'reload' },
        )
      ).status,
    ).toBe(404);

    // Team A cannot access Team B projects, secrets, providers, top-models, or memories
    for (const [method, path, body] of [
      ['GET', '/api/projects?teamId=team-b', undefined],
      ['GET', '/api/projects/team-b-proj/files', undefined],
      ['GET', '/api/teams/team-b/secrets', undefined],
      ['GET', '/api/teams/team-b/providers', undefined],
      ['PUT', '/api/teams/team-b/top-models', { models: [] }],
      ['GET', '/api/teams/team-b/memories', undefined],
    ] as const) {
      const res = await call(s, method, path, PAGE, body);
      expect([403, 404], `${method} ${path}`).toContain(res.status);
    }
  });

  test('a revoked device is still rejected with 401', async () => {
    const s = bootServer({ authToken: AUTH_TOKEN });
    cleanups.push(() => s.dispose());

    const paired = createPairedDevice(s.db, { teamId: s.team.id, name: 'Revocable' });
    const deviceHeaders = { authorization: `Bearer ${paired.token}`, ...PAGE };
    const authHeaders = { authorization: `Bearer ${AUTH_TOKEN}`, ...PAGE };

    expect((await call(s, 'GET', '/api/local-api', deviceHeaders)).status).toBe(200);
    expect(
      (await call(s, 'DELETE', `/api/remote/devices/${paired.device.id}`, authHeaders)).status,
    ).toBe(204);

    for (const [method, path, body] of [
      ['GET', '/api/local-api', undefined],
      ['GET', '/api/projects', undefined],
      ['GET', '/api/computers', undefined],
      ['GET', `/api/teams/${s.team.id}/secrets`, undefined],
      ['GET', '/api/oar/sessions', undefined],
      ['PUT', `/api/teams/${s.team.id}/top-models`, { models: [] }],
      ['POST', '/api/feedback', { message: 'after revoke' }],
    ] as const) {
      const res = await call(s, method, path, deviceHeaders, body);
      expect(res.status, `${method} ${path} after revoke`).toBe(401);
    }

    // Invalid token and missing token are also 401
    expect((await call(s, 'GET', '/api/local-api', {})).status).toBe(401);
    expect(
      (
        await call(s, 'GET', '/api/machines/any/workspaces/reclaimable', {
          authorization: 'Bearer invalid-token',
        })
      ).status,
    ).toBe(401);
  });

  test('agent-originated or non-app approvals are still refused while any signed-in member can approve', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    s.db
      .insert(chief)
      .values({ id: 'chief-1', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-1',
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        title: 't',
        createdAt: 1,
        updatedAt: 1,
        sessionId: 'thread-1',
        sessionOpenedAt: 1,
      })
      .run();

    // 1. Agent / local-api / non-page cannot approve an external connector proposal
    const externalProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: connectorActionId('gmail', 'send_email'),
      targetId: 'mail-1',
      input: { to: 'person@example.com', subject: 'Hello' },
      threadId: 'thread-1',
      scopeProjectId: null,
    });
    expect(() =>
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
        {
          proposalId: externalProposal.proposalId,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: 'local-api',
          interactive: undefined,
        },
      ),
    ).toThrow(expect.objectContaining({ status: 403 }));
    expect(proposalById(s.db, externalProposal.proposalId)?.status).toBe('pending');

    // 2. Non-page browser-secret approval (agent/local-api/IM) is refused,
    //    but a second team member approving interactively in the app is admitted
    const secretProposal = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: BROWSER_SECRET_AUTHORIZE_ACTION,
      targetId: 'secret-target-1',
      input: {
        teamId: s.team.id,
        secretId: 'sec-1',
        secretName: 'API_KEY',
        policyRevision: 1,
        origin: 'https://example.com',
        machineId: 'machine-1',
      },
      threadId: 'thread-1',
      scopeProjectId: null,
    });

    for (const badDecider of ['local-api', 'im:sender-1', 'coordinator', 'unknown-agent']) {
      expect(() =>
        answerProposal(
          { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
          {
            proposalId: secretProposal.proposalId,
            teamId: s.team.id,
            decision: 'allow-once',
            decidedBy: badDecider,
            interactive: 'page',
          },
        ),
      ).toThrow(expect.objectContaining({ status: 403 }));
    }
    expect(proposalById(s.db, secretProposal.proposalId)?.status).toBe('pending');

    // Second team member approves interactively -> not 403 (reaches handler validation)
    addSecondMember(s, 'member-2');
    const secondMemberOutcome = answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.ctx.user },
      {
        proposalId: secretProposal.proposalId,
        teamId: s.team.id,
        decision: 'allow-once',
        decidedBy: 'member-2',
        interactive: 'page',
      },
    );
    expect(['executed', 'failed']).toContain(secondMemberOutcome.status);

    // Non-page write to top-models (e.g. an agent script without same-origin page proof) is still refused
    const bareTopModels = await call(
      s,
      'PUT',
      `/api/teams/${s.team.id}/top-models`,
      { [BROWSER_AUTH_HEADER]: '1' },
      { models: [] },
    );
    expect(bareTopModels.status).toBe(403);
  });
});
