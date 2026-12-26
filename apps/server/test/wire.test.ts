import {
  createTodoBodySchema,
  notificationsResponseSchema,
  projectRecordSchema,
  SLICE1_ACTIONS,
  teamMemberSchema,
  teamRecordSchema,
  todoRecordSchema,
  userRecordSchema,
  WEB_REST_ENDPOINTS,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { coordinatorToolDefs } from '../src/services/coordinator/coordinator-tool-defs.js';
import { bootServer, postProject, req } from './helpers.js';

const INFERRED_ROUTES = [
  'GET /api/todos/{id}/app/preview-target',
  'GET /api/machines/{id}/mobile/capabilities',
  'GET /api/mobile/sessions',
  'POST /api/mobile/sessions',
  'GET /api/mobile/sessions/{sessionId}',
  'DELETE /api/mobile/sessions/{sessionId}',
  'POST /api/mobile/sessions/{sessionId}/control',
  'DELETE /api/mobile/sessions/{sessionId}/control',
  'POST /api/mobile/sessions/{sessionId}/input',
  'POST /api/mobile/sessions/{sessionId}/frames',
  'GET /api/mobile/sessions/{sessionId}/stream',
  'POST /api/teams/{id}/push/apns/devices',
  'DELETE /api/teams/{id}/push/apns/devices',
  'GET /api/instance',
  'GET /api/teams/{id}/voice/status',
  'GET /api/teams/{id}/voice/prompt',
  'POST /api/teams/{id}/voice/speak',
  'POST /api/teams/{id}/voice/spoken-summary',
  'POST /api/teams',
  'POST /api/teams/{id}/skills/prune',
  'POST /api/teams/{id}/skills/reflexion',
  'GET /api/teams/{id}/tracing',
  'PUT /api/teams/{id}/tracing',
  'POST /api/teams/{id}/tracing/test',
  'GET /api/teams/{id}/global-instructions',
  'PUT /api/teams/{id}/global-instructions',
  'POST /api/teams/{id}/global-instructions/resolve',
  'GET /api/oar/coordinator/threads/{threadId}/records',
  'GET /api/oar/sessions/{id}/context-breakdown',
  'GET /api/oar/sessions/{id}/model',
  'PUT /api/oar/sessions/{id}/model',
  'POST /api/oar/sessions/{id}/model',
  'POST /api/oar/sessions/{id}/side-question',
  'POST /api/oar/sessions/{id}/btw',
  'GET /api/teams/{id}/chief/threads/{tid}/context-breakdown',
  'POST /api/teams/{id}/chief/threads/{tid}/side-question',
  'POST /api/teams/{id}/chief/threads/{tid}/btw',
  'POST /api/todos/{id}/btw',
  'GET /api/todos/{id}/recap',
  'GET /api/oar/runtimes/antigravity',
  'GET /api/oar/sessions',
  'GET /api/oar/sessions/{id}',
  'GET /api/oar/sessions/{id}/events',
  'GET /api/oar/sessions/{id}/records',
  'GET /api/oar/sessions/{id}/records/{globalSeq}',
  'POST /api/oar/sessions/{id}/input',
  'DELETE /api/oar/sessions/{id}/input/{clientMessageId}',
  'PUT /api/oar/sessions/{id}/account',
  'POST /api/oar/worker-sessions',
  'GET /api/local-api',
  'POST /api/server/backup/run',
  'POST /api/server/backup/export',
  'POST /api/server/backup/import',
  'POST /api/server/backup/{id}/restore',
  'GET /api/server/deploy/lease',
  'PUT /api/server/deploy/lease',
  'DELETE /api/server/deploy/lease',
  'GET /api/teams/{id}/subscription-quota/{kind}/{accountId}',
  'GET /api/teams/{id}/machines/{mid}/accounts',
  'POST /api/teams/{id}/machines/{mid}/clean-broken-symlinks',
  'POST /api/teams/{team}/machines/{machine}/cleanup',
  'DELETE /api/teams/{id}/machines/{mid}/accounts/{vendor}/{accountId}',
  'PATCH /api/teams/{id}/machines/{mid}/accounts/{vendor}/{accountId}',
  'POST /api/teams/{id}/machines/{mid}/accounts/{vendor}/{accountId}/limit-reset',
  'POST /api/teams/{id}/machines/{mid}/accounts/{vendor}/move-sessions',
  'PUT /api/teams/{id}/machines/{mid}/accounts/{vendor}/active',
  'PUT /api/teams/{id}/machines/{mid}/accounts/{vendor}/order',
  'GET /api/conversations/{id}/messages/{messageId}/file/raw',
  'GET /api/teams/{id}/projects',
  'POST /api/teams/{id}/projects',
  'POST /api/teams/{id}/presence',
  'DELETE /api/teams/{id}/presence',
  'POST /api/teams/{id}/notifications/{entityId}/delivery-failed',
  'POST /api/projects',
  'PATCH /api/projects/{id}',
  'PATCH /api/user/me',
  'PATCH /api/teams/{id}',
  'PATCH /api/todos/{id}',
  'PUT /api/schedules/{id}',
  'PATCH /api/schedules/{id}',
  'DELETE /api/todos/{id}',
  'DELETE /api/projects/{id}',
  'POST /api/actions/proposals/{id}/answer',
  'GET /api/actions/journal',
  'GET /api/actions/proposals',
  'POST /api/actions/journal/{id}/undo',
  'DELETE /api/schedules/{id}',
  'POST /api/schedules/{id}/run',
  'DELETE /api/teams/{id}/skills/{sid}',
  'PATCH /api/teams/{id}/skills/{sid}/state',
  'DELETE /api/teams/{id}/providers/{pid}',
  'POST /api/teams/{id}/providers/{pid}/test',
  'GET /api/teams/{id}/providers/{pid}/upstream-models',
  'POST /api/teams/{id}/providers/runtimes/check-updates',
  'POST /api/teams/{id}/providers/runtimes/{runtime}/update',
  'GET /api/teams/{id}/im/connections',
  'POST /api/teams/{id}/im/slack',
  'POST /api/teams/{id}/im/wechat/login',
  'GET /api/teams/{id}/im/wechat/login/{loginId}',
  'DELETE /api/teams/{id}/im/connections/{connId}',
  'POST /api/teams/{id}/im/connections/{connId}/reconnect',
  'GET /api/teams/{id}/im/pairing-requests',
  'GET /api/teams/{id}/im/diagnostics',
  'POST /api/teams/{id}/im/pairing-requests/approve-code',
  'POST /api/teams/{id}/im/pairing-requests/{requestId}/approve',
  'POST /api/teams/{id}/im/pairing-requests/{requestId}/reject',
  'GET /api/teams/{id}/mail/accounts',
  'POST /api/teams/{id}/mail/accounts',
  'PATCH /api/teams/{id}/mail/accounts/{accountId}',
  'DELETE /api/teams/{id}/mail/accounts/{accountId}',
  'POST /api/teams/{id}/mail/accounts/{accountId}/rules',
  'DELETE /api/teams/{id}/mail/accounts/{accountId}/rules/{ruleId}',
  'POST /api/teams/{id}/mail/accounts/{accountId}/retry',
  'GET /api/teams/{id}/mcp-connectors/directory',
  'GET /api/teams/{id}/mcp-connectors/composio',
  'PUT /api/teams/{id}/mcp-connectors/composio/key',
  'DELETE /api/teams/{id}/mcp-connectors/composio/key',
  'POST /api/teams/{id}/mcp-connectors/composio/connect',
  'POST /api/teams/{id}/mcp-connectors/composio/{cid}/complete',
  'GET /api/teams/{id}/mcp-connectors',
  'POST /api/teams/{id}/mcp-connectors',
  'PATCH /api/teams/{id}/mcp-connectors/{cid}',
  'DELETE /api/teams/{id}/mcp-connectors/{cid}',
  'POST /api/teams/{id}/mcp-connectors/{cid}/check',
  'POST /api/teams/{id}/mcp-connectors/oauth/start',
  'POST /api/teams/{id}/mcp-connectors/oauth/relay/start',
  'GET /api/teams/{id}/mcp-connectors/oauth/relay/{flowId}',
  'POST /api/teams/{id}/mcp-connectors/oauth/relay/complete',
  'POST /api/teams/{id}/mcp-connectors/oauth/relay/cancel',
  'GET /api/teams/{id}/mcp-connectors/github',
  'POST /api/teams/{id}/mcp-connectors/github/bind',
  'POST /api/teams/{id}/mcp-connectors/github/device',
  'POST /api/teams/{id}/mcp-connectors/github/device/{attempt}',
  'DELETE /api/teams/{id}/mcp-connectors/github/device/{attempt}',
  'POST /api/teams/{id}/mcp-connectors/{cid}/github/installations',
  'GET /api/teams/{id}/secrets',
  'POST /api/teams/{id}/secrets',
  'PATCH /api/teams/{id}/secrets/{sid}',
  'DELETE /api/teams/{id}/secrets/{sid}',
  'POST /api/teams/{id}/secret-requests',
  'POST /api/teams/{id}/code-requests',
  'POST /api/teams/{id}/project-create-requests',
  'GET /api/teams/{id}/web-search',
  'PUT /api/teams/{id}/web-search',
  'POST /api/teams/{id}/web-search/test',
  'POST /api/teams/{id}/web-search/query',
  'GET /api/remote/descriptor',
  'POST /api/remote/local-proof',
  'GET /api/remote/tailscale',
  'POST /api/remote/tailscale',
  'GET /api/remote/lan/hosts',
  'GET /api/remote/tailnet/peers',
  'POST /api/remote/tailnet/jobs',
  'POST /api/remote/tailnet/jobs/{id}/retry',
  'POST /api/remote/tailnet/jobs/{id}/cancel',
  'GET /api/remote/routes',
  'POST /api/feedback',
  'GET /api/auth/session',
  'POST /api/auth/password',
  'POST /api/auth/device-token',
  'GET /api/remote/sign-in-password',
  'PUT /api/remote/sign-in-password',
  'POST /api/auth/access',
  'GET /api/auth/clerk/config',
  'POST /api/auth/clerk',
  'POST /api/auth/signout',
  'POST /api/auth/stream-ticket',
  'GET /api/remote/pairing',
  'POST /api/remote/pairing',
  'DELETE /api/remote/pairing/{id}',
  'POST /api/remote/pair',
  'GET /api/remote/devices',
  'DELETE /api/remote/devices/{id}',
  'GET /api/remote/webrtc',
  'PATCH /api/remote/webrtc',
  'POST /api/remote/signal/ticket',
  'GET /api/remote/signal/events',
  'GET /api/remote/signal/messages',
  'POST /api/remote/signal/send',
  'DELETE /api/remote/signal/peer',
  'POST /api/teams/{id}/chief/threads',
  'GET /api/teams/{id}/chief/threads/{tid}',
  'GET /api/teams/{id}/chief/diagnostics',
  'POST /api/conversations/{id}/messages',
  'POST /api/teams/{id}/chief/threads/{tid}/retry',
  'POST /api/teams/{id}/chief/threads/{tid}/questions/{requestId}/answer',
  'POST /api/teams/{id}/chief/threads/{tid}/questions/{requestId}/cancel',
  'POST /api/teams/{id}/chief/retro-proposals/{pid}/{decision}',
  'DELETE /api/teams/{id}/chief/threads/{tid}/messages/{mid}',
  'POST /api/teams/{id}/chief/threads/{tid}/messages/{mid}/steer',
  'POST /api/teams/{id}/chief/threads/{tid}/stop',
  'POST /api/todos/{id}/orchestrate',
  'POST /api/todos/{id}/stop-and-done',
  'POST /api/todos/{id}/archive',
  'POST /api/todos/{id}/unarchive',
  'POST /api/todos/{id}/resume',
  'GET /api/needs-you',
  'DELETE /api/machines/{id}',
  'POST /api/machines/{id}/revoke',
  'POST /api/machines/{id}/desktop/install',
  'POST /api/machines/{id}/desktop/permission-settings',
  'POST /api/machines/{id}/desktop/start-driver',
  'GET /api/machines/{id}/own-computer/activity',
  'GET /api/teams/{id}/machine-enrollments',
  'POST /api/teams/{id}/machine-enrollments/{enrollId}/reject',
  'GET /api/teams/{id}/machines/here',
  'GET /api/teams/{id}/secrets/audit',
  'POST /api/conversations/{id}/stop',
  'POST /api/oar/sessions/{id}/stop',
  'GET /api/teams/{id}/memories',
  'GET /api/teams/{id}/memories/autodream/snapshots',
  'POST /api/teams/{id}/memories/autodream/undo',
  'PATCH /api/teams/{id}/memories/{mid}',
  'DELETE /api/teams/{id}/memories/{mid}',
  'POST /api/teams/{id}/memory-edits',
  'GET /api/teams/{id}/memory-edits/current',
  'POST /api/teams/{id}/memory-edits/{eid}/stop',
  'GET /api/projects/{id}/repo-instructions',
  'GET /api/builds/{id}/plans',
  'POST /api/builds/{id}/plans/{planId}/pause-auto-approve',
  'GET /api/builds/{id}/changes',
  'GET /api/builds/{id}/changes/file',
  'GET /api/builds/{id}/usage',
  'GET /api/prs',
  'POST /api/uploads/grant',
  'POST /api/uploads/upload',
  'GET /api/attachments/{id}',
  'GET /api/threads/{id}/design',
  'GET /api/threads/{id}/design/{fileName}/versions',
  'POST /api/threads/{id}/design/{fileName}/versions',
  'GET /api/teams/{id}/composer-history',
  'GET /api/teams/{id}/drafts/{scope}',
  'PUT /api/teams/{id}/drafts/{scope}',
  'POST /api/builds/{id}/stop',
  'POST /api/builds/{id}/retry-now',
  'GET /api/builds/{id}/model-choices',
  'POST /api/builds/{id}/model',
  'GET /api/teams/{id}/chief/threads/{tid}/model-choices',
  'POST /api/teams/{id}/chief/threads/{tid}/model',
  'PUT /api/teams/{id}/chief/threads/{tid}/model',
  'GET /api/todos/{id}/model',
  'PUT /api/todos/{id}/model',
  'GET /api/teams/{id}/usage/conversations',
  'POST /api/builds/{id}/tasks/{taskId}/stop',
  'GET /api/teams/{id}/subscription-models/{vendor}',
  'PUT /api/teams/{id}/subscription-models/{vendor}',
  'GET /api/teams/{id}/subscription-models/{vendor}/upstream',
  'POST /api/teams/{id}/subscription-models/{vendor}/test',
  'GET /api/teams/{id}/model-sources',
  'PUT /api/teams/{id}/provider-order',
  'PATCH /api/machines/{id}',
  'GET /api/github/repos',
  'POST /api/teams/{id}/github/oauth/authorize',
  'GET /api/teams/{id}/github/connection',
  'DELETE /api/teams/{id}/github/connection',
  'POST /api/teams/{id}/github/connection/device',
  'POST /api/teams/{id}/github/connection/device/{attempt}',
  'DELETE /api/teams/{id}/github/connection/device/{attempt}',
  'POST /api/fs/pick',
  'GET /api/fs/list',
  'GET /api/projects/{id}/files',
  'POST /api/teams/{teamId}/engine-runs/{stepId}/screen',
  'POST /api/teams/{teamId}/engine-runs/{stepId}/takeover',
  'PATCH /api/teams/{teamId}/engine-runs/{stepId}/takeover',
  'DELETE /api/teams/{teamId}/engine-runs/{stepId}/takeover',
  'GET /api/teams/{teamId}/engine-runs/{stepId}/pty-log',
  'GET /api/teams/{id}/skills/github-candidates',
  'GET /api/bootstrap',
  'GET /api/teams/{teamId}/hc/status',
  'GET /api/teams/{teamId}/hc/machines',
  'POST /api/teams/{teamId}/hc/machines',
  'POST /api/teams/{teamId}/hc/machines/{name}/connect',
  'DELETE /api/teams/{teamId}/hc/machines/{name}',
  'GET /api/teams/{teamId}/hc/machines/policies',
  'PUT /api/teams/{teamId}/hc/machines/{name}/policy',
  'GET /api/teams/{teamId}/hc/browsers',
  'POST /api/teams/{teamId}/hc/browsers',
  'DELETE /api/teams/{teamId}/hc/browsers/{id}',
  'GET /api/teams/{teamId}/hc/desktop/status',
  'POST /api/teams/{teamId}/hc/desktop/start',
  'POST /api/teams/{teamId}/hc/desktop/stop',
  'POST /api/teams/{teamId}/hc/profiles/login',
  'GET /api/teams/{teamId}/hc/harnesses/versions',
  'POST /api/teams/{teamId}/hc/harnesses/update',
  'GET /api/teams/{teamId}/hc/trajectory',
  'GET /api/teams/{teamId}/hc/terminals',
  'POST /api/teams/{teamId}/hc/terminals',
  'POST /api/teams/{teamId}/hc/terminals/{id}/send',
  'GET /api/teams/{teamId}/hc/terminals/{id}/read',
  'DELETE /api/teams/{teamId}/hc/terminals/{id}',
  'POST /api/teams/{teamId}/hc/terminals/{id}/ticket',
  'GET /api/teams/{teamId}/hc/reports',
  'GET /api/teams/{teamId}/hc/tasks',
  'GET /api/teams/{teamId}/hc/tasks/{taskId}',
  'POST /api/hc/report',
  'GET /api/machines/{id}/workspaces/reclaimable',
  'GET /api/schedules/{id}/runs',
  'GET /api/schedules/activity',
  'GET /api/schedules/deliveries',
  'POST /api/projects/{id}/triggers/sync',
  'POST /api/webhook/events/{source}',
  'POST /api/oar/sessions/{id}/handoff',
  'POST /api/teams/{id}/mcp-servers/parse-paste',
  'POST /api/teams/{teamId}/computers/{computerId}/browser-action',
  'POST /api/teams/{teamId}/computers/{computerId}/clipboard',
  'POST /api/teams/{teamId}/computers/{computerId}/filechooser',
  'GET /api/teams/{id}/acp/registry',
  'POST /api/teams/{id}/machines/{machineId}/acp/agents',
  'DELETE /api/teams/{id}/machines/{machineId}/acp/agents/{agentId}',
  'GET /api/teams/{id}/harness-versions',
  'PUT /api/teams/{id}/harness-versions',
  'POST /api/teams/{id}/machines/{machineId}/align',
  'GET /api/release/desktop',
  'POST /api/oar/sessions/{id}/approvals/{requestId}',
  'GET /api/diagnostics/errors',
  'GET /api/teams/{id}/settings/agent-snapshot',
  'GET /api/teams/{id}/settings/agent-tools',
  'PATCH /api/teams/{id}/settings/agent-tools',
];

const CORE_ROUTES = [
  'GET /api/user/me',
  'GET /api/teams',
  'GET /api/teams/{id}/members',
  'GET /api/teams/{id}/notifications',
  'GET /api/teams/{id}/stream',
  'GET /api/projects',
  'GET /api/projects/{id}/todos',
  'GET /api/projects/{id}/builds',
  'GET /api/projects/{id}/branches',
  'GET /api/todos',
  'GET /api/todos/{id}',
  'GET /api/conversations/{id}/messages',
  'GET /api/schedules',
  'POST /api/projects/{id}/todos',
  'POST /api/schedules',
];

const M2C_ROUTES = [
  'GET /api/search',
  'GET /api/teams/{id}/providers',
  'POST /api/teams/{id}/providers',
  'PATCH /api/teams/{id}/providers/{pid}',
  'DELETE /api/teams/{id}/providers/{pid}',
  'GET /api/teams/{id}/secrets',
  'POST /api/teams/{id}/secrets',
  'PATCH /api/teams/{id}/secrets/{sid}',
  'DELETE /api/teams/{id}/secrets/{sid}',
  'POST /api/teams/{id}/secret-requests',
  'POST /api/teams/{id}/code-requests',
  'POST /api/teams/{id}/project-create-requests',
];

const M5_ROUTES = [
  'GET /api/teams/{id}/machines',
  'GET /api/teams/{id}/models',
  'GET /api/teams/{id}/progress',
  'GET /api/teams/{id}/skills/{sid}',
  'GET /api/teams/{id}/skills/{sid}/file',
  'GET /api/skills',
  'GET /api/conversations/{id}/stream',
  'PUT /api/streams/{connectionId}/conversations',
];

function normalizePath(path: string): string {
  return path.replaceAll(/:([A-Za-z]+)/g, '{$1}');
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function expectErrorShape(res: Response, status: number): Promise<void> {
  expect(res.status).toBe(status);
  const body = await json(res);
  expect(Object.keys(body)).toEqual(['error']);
  expect(typeof body.error).toBe('string');
}

describe('the route surface = the 02 §6.1 vocabulary', () => {
  const { app } = bootServer();
  const have = new Set(
    app.routes
      .filter(
        (r) =>
          r.method !== 'ALL' && r.path.startsWith('/api') && !r.path.startsWith('/api/machine/'),
      )
      .map((r) => `${r.method} ${normalizePath(r.path)}`),
  );
  const canon = new Set([
    ...WEB_REST_ENDPOINTS.map((e) => `${e.method} ${e.path}`),
    ...INFERRED_ROUTES,
  ]);

  test('M2a the core surface is fully present', () => {
    for (const route of CORE_ROUTES) {
      expect(have.has(route), `missing ${route}`).toBe(true);
    }
  });

  test('M2c the secrets/search surface is fully present', () => {
    for (const route of M2C_ROUTES) {
      expect(have.has(route), `missing ${route}`).toBe(true);
    }
  });

  test('M5 the merged surface is fully present (vocabulary completed + conversation stream + detail reads)', () => {
    for (const route of M5_ROUTES) {
      expect(have.has(route), `missing ${route}`).toBe(true);
    }
  });

  test('no invented paths outside the vocabulary ([inferred] surfaces explicitly registered)', () => {
    expect([...have].filter((route) => !canon.has(route)).sort()).toEqual([]);
  });

  test('the vocabulary lists no route the server no longer serves', () => {
    const listed = WEB_REST_ENDPOINTS.map((e) => `${e.method} ${e.path}`);
    expect(listed.filter((route) => !have.has(route)).sort()).toEqual([]);
  });

  test('every registry action has a generated face on its declared surfaces and none on mcp/cli', () => {
    const WEB_ACTION_ROUTES: Record<string, string> = {
      'project.archive': 'POST /api/projects/{id}/archive',
      'project.unarchive': 'POST /api/projects/{id}/unarchive',
      'project.delete': 'DELETE /api/projects/{id}',
    };
    const coordinatorDefs = coordinatorToolDefs();
    for (const entry of SLICE1_ACTIONS) {
      expect(entry.surfaces).not.toContain('mcp');
      expect(entry.surfaces).not.toContain('cli');
      if (entry.surfaces.includes('coordinator') && entry.toolName !== undefined) {
        const def = coordinatorDefs.find((tool) => tool.name === entry.toolName);
        expect(def?.description, `coordinator copy for ${entry.toolName}`).toBeTruthy();
        expect(
          (def?.parameters as { type?: string } | undefined)?.type,
          `coordinator parameters for ${entry.toolName}`,
        ).toBe('object');
      }
      if (entry.surfaces.includes('web')) {
        const route = WEB_ACTION_ROUTES[entry.id];
        expect(route, `web face for ${entry.id}`).toBeDefined();
        expect(have.has(route ?? ''), `live route for ${entry.id}`).toBe(true);
      }
    }
  });
});

describe('seed shape-keeping endpoints (02 §2)', () => {
  const s = bootServer();

  test('GET /api/user/me returns the seed user, shape kept', async () => {
    for (const path of ['/api/user/me']) {
      const res = await req(s.app, 'GET', path);
      expect(res.status).toBe(200);
      expect(userRecordSchema.safeParse(await res.json()).success).toBe(true);
      expect(res.headers.get('set-cookie')).toContain('cairn_session=');
      expect(res.headers.get('set-cookie')).toContain('HttpOnly');
    }
  });

  test('GET /api/teams always returns the one seeded row', async () => {
    const res = await req(s.app, 'GET', '/api/teams');
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(1);
    expect(teamRecordSchema.safeParse(body[0]).success).toBe(true);
  });

  test('GET /api/teams/{id}/members returns only oneself (the r2 cached sample shape)', async () => {
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/members`);
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(1);
    expect(teamMemberSchema.safeParse(body[0]).success).toBe(true);
    expect((body[0] as { memberType: string }).memberType).toBe('user');
  });

  test('an unknown team id is always 404 {error} (the team stays one row)', async () => {
    await expectErrorShape(await req(s.app, 'GET', '/api/teams/nope/members'), 404);
  });

  test('GET /api/teams/{id}/notifications → {unreadThreadIds}', async () => {
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/notifications`);
    expect(notificationsResponseSchema.safeParse(await res.json()).success).toBe(true);
  });
});

describe('todo CRUD (the demo surface: curl create/read/update/delete)', () => {
  async function setup() {
    const s = bootServer();
    const projectId = await postProject(s.app);
    return { ...s, projectId };
  }

  test('POST /api/projects [inferred] -> 201 ProjectRecord', async () => {
    const s = bootServer();
    const res = await req(s.app, 'POST', '/api/projects', { name: 'demo' });
    expect(res.status).toBe(201);
    expect(projectRecordSchema.safeParse(await res.json()).success).toBe(true);
    const list = (await (
      await req(s.app, 'GET', `/api/projects?teamId=${s.team.id}`)
    ).json()) as unknown[];
    expect(list).toHaveLength(1);
  });

  test('create: POST todos {title,spec} (the r3 §3.1 body verbatim) -> 201 TodoRecord', async () => {
    const s = await setup();
    const body: unknown = { title: '写贡献指南', spec: '> 原始诉求\n\n要求：README 末尾追加' };
    expect(createTodoBodySchema.safeParse(body).success).toBe(true);
    const res = await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, body);
    expect(res.status).toBe(201);
    const record = await res.json();
    expect(todoRecordSchema.safeParse(record).success).toBe(true);
    const doc = todoRecordSchema.parse(record);
    expect(doc.phase).toBe('todo');
    expect(doc.seqNum).toBe(1);
    expect(doc.v).toBe(1);
    expect(doc.ownerId).toBe(s.user.id);
  });

  test('read: the project/team list surfaces + a single read', async () => {
    const s = await setup();
    const created = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, { title: 'a', spec: '' })
      ).json(),
    );
    await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, { title: 'b', spec: '' });
    const byProject = (await (
      await req(s.app, 'GET', `/api/projects/${s.projectId}/todos`)
    ).json()) as unknown[];
    expect(byProject).toHaveLength(2);
    const byTeam = (await (
      await req(s.app, 'GET', `/api/todos?teamId=${s.team.id}`)
    ).json()) as unknown[];
    expect(byTeam).toHaveLength(2);
    expect((byTeam[1] as { seqNum: number }).seqNum).toBe(2);
    const one = await req(s.app, 'GET', `/api/todos/${created.id}`);
    expect(todoRecordSchema.safeParse(await one.json()).success).toBe(true);
  });

  test('update: PATCH todos/{id} -> v increments; an illegal phase transition 409s', async () => {
    const s = await setup();
    const created = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, { title: 'a', spec: 'x' })
      ).json(),
    );
    const patched = await req(s.app, 'PATCH', `/api/todos/${created.id}`, {
      title: 'a2',
      spec: 'y',
    });
    expect(patched.status).toBe(200);
    const doc = todoRecordSchema.parse(await patched.json());
    expect(doc.title).toBe('a2');
    expect(doc.v).toBe(created.v + 1);
    const closed = todoRecordSchema.parse(
      await (await req(s.app, 'PATCH', `/api/todos/${created.id}`, { phase: 'closed' })).json(),
    );
    expect(closed.phase).toBe('closed');
    await expectErrorShape(
      await req(s.app, 'PATCH', `/api/todos/${created.id}`, { phase: 'planning' }),
      409,
    );
    const reopened = todoRecordSchema.parse(
      await (await req(s.app, 'PATCH', `/api/todos/${created.id}`, { phase: 'todo' })).json(),
    );
    expect(reopened.phase).toBe('todo');
    const moved = todoRecordSchema.parse(
      await (await req(s.app, 'PATCH', `/api/todos/${created.id}`, { phase: 'done' })).json(),
    );
    expect(moved.phase).toBe('done');
    expect(moved.v).toBe(reopened.v + 1);
    await expectErrorShape(
      await req(s.app, 'PATCH', `/api/todos/${created.id}`, { phase: 'confirm' }),
      409,
    );
    const reordered = todoRecordSchema.parse(
      await (await req(s.app, 'PATCH', `/api/todos/${created.id}`, { orderIndex: 5 })).json(),
    );
    expect(reordered.orderIndex).toBe(5);
  });

  test('delete: DELETE todos/{id} -> 204; read again 404; delete again 404', async () => {
    const s = await setup();
    const created = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, { title: 'a', spec: '' })
      ).json(),
    );
    expect((await req(s.app, 'DELETE', `/api/todos/${created.id}`)).status).toBe(204);
    await expectErrorShape(await req(s.app, 'GET', `/api/todos/${created.id}`), 404);
    await expectErrorShape(await req(s.app, 'DELETE', `/api/todos/${created.id}`), 404);
  });

  test('error shapes: unknown id 404 / bad body 400 (the single {error} shape)', async () => {
    const s = await setup();
    await expectErrorShape(await req(s.app, 'GET', '/api/todos/nope'), 404);
    await expectErrorShape(await req(s.app, 'GET', '/api/no-such-route'), 404);
    await expectErrorShape(
      await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, { title: 'only-title' }),
      400,
    );
    await expectErrorShape(
      await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, null),
      400,
    );
  });
});

describe('every response shape re-verified with zod (fields are the contract, 02/A9)', () => {
  test('every response body of the CRUD chain passes the shared schema', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    const created = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'x', spec: '' })
    ).json()) as { id: string };
    expect(todoRecordSchema.safeParse(created).success).toBe(true);
    const list = await (await req(s.app, 'GET', `/api/todos?teamId=${s.team.id}`)).json();
    expect(z.array(todoRecordSchema).safeParse(list).success).toBe(true);
    const one = await (await req(s.app, 'GET', `/api/todos/${created.id}`)).json();
    expect(todoRecordSchema.safeParse(one).success).toBe(true);
  });
});
