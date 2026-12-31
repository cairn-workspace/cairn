import { type ConnectorCardContent, connectorCardOf, REQUEST_CONNECTOR_TOOL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, mcpConnector } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { compactionStateBlock } from '../src/runtime/conversations/compaction-state.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const WHY = 'Check Linear issues for the release checklist';

function insertConnector(
  slug: string,
  label: string,
  status: 'connected' | 'needs_auth' = 'connected',
) {
  const now = Date.now();
  const id = `conn-${slug}`;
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
    sessionId: 'coord-connector-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    turnOwnerMessageIds: () => ['owner-msg-1'],
  }).find((item) => item.name === REQUEST_CONNECTOR_TOOL);
  if (tool === undefined)
    throw new Error(`the Coordinator is not offered ${REQUEST_CONNECTOR_TOOL}`);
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

const card = (requestId: string): ConnectorCardContent | null =>
  connectorCardOf(
    H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content,
  );

const wakes = () =>
  H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .all()
    .map((row) => row.content);

describe('request_connector', () => {
  test('posts one waiting connector card naming the app, deduplicates, and survives compaction', async () => {
    const asked = await ask({ connector: 'linear', description: WHY });
    expect(card(asked.requestId)).toMatchObject({
      status: 'waiting',
      slug: 'linear',
      name: 'Linear',
      description: WHY,
      askedFor: ['owner-msg-1'],
    });
    expect((await ask({ connector: 'Linear', description: WHY })).requestId).toBe(asked.requestId);
    expect(wakes()).toEqual([]);
    expect(compactionStateBlock(H.s.db, { teamId: H.teamId, threadId: H.threadId })).toContain(WHY);
  });

  test('refuses an app that is already connected', async () => {
    insertConnector('linear', 'Linear', 'connected');
    await expect(ask({ connector: 'linear', description: WHY })).rejects.toThrow(
      /already connected/,
    );
  });

  test('settling as connected updates the card and wakes the Coordinator', async () => {
    const { requestId } = await ask({ connector: 'linear', description: WHY });
    const connectorId = insertConnector('linear', 'Linear', 'connected');
    const res = await answer({ decision: 'connect', requestId, connectorId });
    expect(res.status).toBe(200);
    expect(card(requestId)).toMatchObject({
      status: 'connected',
      connected: { connectorId, label: 'Linear' },
    });
    expect(wakes()).toEqual([expect.stringContaining('Linear')]);
  });

  test('declining settles the card and wakes the Coordinator, and connecting later still works', async () => {
    const { requestId } = await ask({ connector: 'notion', description: 'Read Notion spec' });
    const declined = await answer({ decision: 'cancel', requestId });
    expect(declined.status).toBe(200);
    expect(card(requestId)?.status).toBe('declined');
    expect(wakes()).toEqual([expect.stringContaining('Notion')]);

    const connectorId = insertConnector('notion', 'Notion', 'connected');
    const connected = await answer({ decision: 'connect', requestId, connectorId });
    expect(connected.status).toBe(200);
    expect(card(requestId)?.status).toBe('connected');
  });
});
