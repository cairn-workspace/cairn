import fs from 'node:fs';
import path from 'node:path';
import { connectorCardOf, REQUEST_CONNECTOR_TOOL, REQUEST_CONNECTOR_TOOL_DEF } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, mcpConnector } from '../src/db/schema.js';
import { REQUIRED_APP_PERMISSIONS } from '../src/integrations/github-app-token.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const UPDATE_URL =
  'https://github.com/organizations/acme-org/settings/installations/777/permissions/update';

function insertConnector(
  slug: string,
  label: string,
  status: 'connected' | 'needs_auth' = 'connected',
) {
  const now = Date.now();
  const id = `conn-${slug}-${now}`;
  H.s.db
    .insert(mcpConnector)
    .values({
      id,
      teamId: H.teamId,
      slug,
      label,
      url: `https://mcp.${slug}.app/mcp`,
      catalogId: slug,
      authKind: 'oauth',
      status,
      transport: 'http',
      origin: 'cairn',
      headerNames: [],
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

function ask(params: Record<string, unknown>) {
  const tool = buildCoordinatorMcpTools({
    db: H.s.db,
    store: oarWorkerDispatchOf(H.s.ctx).store,
    machineHub: H.s.machineHub,
    secretBox: H.s.secretBox,
    convHub: H.s.convHub,
    hub: H.s.hub,
    user: H.s.user,
    teamId: H.teamId,
    sessionId: 'coord-boundary-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    turnOwnerMessageIds: () => ['owner-msg-1'],
  }).find((item) => item.name === REQUEST_CONNECTOR_TOOL);
  if (tool === undefined) {
    throw new Error(`the Coordinator is not offered ${REQUEST_CONNECTOR_TOOL}`);
  }
  return Promise.resolve()
    .then(() => tool.invoke(params))
    .then((result) => result as { requestId: string; status: string });
}

const answer = (body: Record<string, unknown>) =>
  H.s.app.request(`/api/teams/${H.teamId}/connector-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('ConnectorCard blocking prompt unification and 3-tier boundary contract (#8977)', () => {
  test('02-coordinator-and-tasks.md codifies the canonical 3-tier card vs notification vs settings boundary', () => {
    const doc = fs.readFileSync(
      path.join(REPO_ROOT, 'docs/architecture/02-coordinator-and-tasks.md'),
      'utf8',
    );
    expect(doc).toContain('ConnectorCard');
    expect(doc).toContain('notifyTodo');
    expect(doc).toContain('AppsSection.tsx');
    expect(doc).toContain('InlineErrorSlot');
  });

  test('REQUEST_CONNECTOR_TOOL_DEF exposes reason, missingPermissions, and actionUrl on one unified primitive', () => {
    const props = REQUEST_CONNECTOR_TOOL_DEF.parameters.properties as Record<string, unknown>;
    expect(props).toHaveProperty('reason');
    expect(props).toHaveProperty('missingPermissions');
    expect(props).toHaveProperty('actionUrl');
  });

  test('allows posting and settling a permissions ConnectorCard for an already-connected GitHub integration', async () => {
    insertConnector('github', 'GitHub', 'connected');

    const badUrl = await ask({
      connector: 'github',
      reason: 'permissions',
      description: 'Read CI check runs on pull requests',
      missingPermissions: ['actions:read', 'checks:read'],
      actionUrl: 'https://evil.example/phish',
    }).catch((err: unknown) => err);
    expect(badUrl).toBeInstanceOf(Error);

    const posted = await ask({
      connector: 'github',
      reason: 'permissions',
      description: 'Read CI check runs on pull requests',
      missingPermissions: ['actions:read', 'checks:read'],
      actionUrl: UPDATE_URL,
    });
    expect(posted.status).toBe('waiting');

    const row = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, posted.requestId))
      .get();
    const card = connectorCardOf(row?.content);
    expect(card?.reason).toBe('permissions');
    expect(card?.missingPermissions).toEqual(['actions:read', 'checks:read']);
    expect(card?.actionUrl).toBe(UPDATE_URL);

    upsertGithubConnection(
      { db: H.s.db, box: H.s.secretBox },
      { teamId: H.teamId, login: 'octocat', accessToken: 'ghu_app_user_token', scope: '' },
    );
    const granted: Record<string, string> = { ...REQUIRED_APP_PERMISSIONS };
    let reachable = true;
    H.s.ctx.githubFetch = async () =>
      new Response(
        JSON.stringify({
          installations: [
            { id: 777, target_type: 'Organization', permissions: granted },
            { id: 888, target_type: 'Organization', permissions: {} },
          ],
        }),
        { status: reachable ? 200 : 503 },
      );
    const statusOf = () =>
      connectorCardOf(
        H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, posted.requestId)).get()
          ?.content,
      )?.status;

    delete granted.actions;
    const early = await answer({ decision: 'connect', requestId: posted.requestId });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ missingPermissions: ['actions:read'] });
    expect(statusOf()).toBe('waiting');

    granted.actions = 'read';
    reachable = false;
    const offline = await answer({ decision: 'connect', requestId: posted.requestId });
    expect(offline.status).toBe(502);
    expect(await offline.json()).toMatchObject({ code: 'github_permission_check_failed' });
    expect(statusOf()).toBe('waiting');

    reachable = true;
    const settled = await answer({ decision: 'connect', requestId: posted.requestId });
    expect(settled.status).toBe(200);
    const body = (await settled.json()) as { status: string; reason?: string };
    expect(body.status).toBe('connected');
    expect(body.reason).toBe('permissions');

    const wakes = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, H.threadId))
      .all();
    expect(wakes.some((w) => /accepted the updated GitHub permissions/i.test(w.content))).toBe(
      true,
    );
  });

  test('allows posting and settling a reauth ConnectorCard for an expired connected integration', async () => {
    const connId = insertConnector('linear', 'Linear', 'connected');

    const posted = await ask({
      connector: 'linear',
      reason: 'reauth',
      description: 'Reconnect Linear to read sprint issues',
    });
    expect(posted.status).toBe('waiting');

    const settled = await answer({
      decision: 'connect',
      requestId: posted.requestId,
      connectorId: connId,
    });
    expect(settled.status).toBe(200);

    const wakes = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, H.threadId))
      .all();
    expect(wakes.some((w) => /re-authenticated Linear/i.test(w.content))).toBe(true);
  });
});
