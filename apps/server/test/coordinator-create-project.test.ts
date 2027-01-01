import { CREATE_PROJECT_TOOL, projectCreateCardOf } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, project } from '../src/db/schema.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

registerChiefHarness();

function connectGithub() {
  H.s.ctx.githubFetch = async () =>
    Response.json({ full_name: 'acme/shop', private: false, default_branch: 'main' });
  upsertGithubConnection(
    { db: H.s.db, box: H.s.secretBox },
    { teamId: H.teamId, login: 'octo', accessToken: 'ghp_test_token', scope: 'repo' },
  );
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
    sessionId: 'coord-create-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    turnOwnerMessageIds: () => ['owner-msg-1'],
  }).find((item) => item.name === CREATE_PROJECT_TOOL);
  if (tool === undefined) throw new Error(`${CREATE_PROJECT_TOOL} is not offered`);
  return Promise.resolve().then(() => tool.invoke(params)) as Promise<{
    requestId: string;
    status: string;
    note: string;
  }>;
}

const answer = (body: Record<string, unknown>) =>
  H.s.app.request(`/api/teams/${H.teamId}/project-create-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function postedCreateCard(requestId: string) {
  const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  return row ? projectCreateCardOf(row.content) : null;
}

describe('coordinator create_project owner confirmation card', () => {
  test('posts waiting card without creating project row and deduplicates repeat calls', async () => {
    const beforeCount = H.s.db.select().from(project).all().length;
    const first = await ask({ name: '小工具', description: 'Track small utility scripts' });
    expect(first.status).toBe('waiting');
    expect(typeof first.requestId).toBe('string');
    expect(typeof first.note).toBe('string');
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount);

    expect(postedCreateCard(first.requestId)).toMatchObject({
      kind: CREATE_PROJECT_TOOL,
      requestId: first.requestId,
      status: 'waiting',
      proposedName: '小工具',
      description: 'Track small utility scripts',
    });

    const repeat = await ask({ name: '小工具', description: 'Duplicate' });
    expect(repeat.requestId).toBe(first.requestId);
    expect(repeat.status).toBe('waiting');
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount);
  });

  test('owner approval creates project once, emits project.updated, and rejects retry with 409', async () => {
    const heard: unknown[] = [];
    const unsub = H.s.hub.subscribe(H.teamId, {
      send: async (event) => {
        heard.push(event);
      },
    });
    try {
      const beforeCount = H.s.db.select().from(project).all().length;
      const asked = await ask({ name: '小工具' });
      expect(H.s.db.select().from(project).all().length).toBe(beforeCount);

      const approveRes = await answer({
        decision: 'create',
        requestId: asked.requestId,
        name: '工具箱',
      });
      expect(approveRes.status).toBe(200);
      const { card } = (await approveRes.json()) as {
        card: { status: string; created?: { projectId: string; projectName: string } };
      };
      expect(card.status).toBe('created');
      expect(card.created?.projectName).toBe('工具箱');

      const projectId = card.created!.projectId;
      const row = H.s.db.select().from(project).where(eq(project.id, projectId)).get();
      expect(row?.name).toBe('工具箱');
      expect(row?.teamId).toBe(H.teamId);
      expect(row?.repoKind).toBeNull();
      expect(H.s.db.select().from(project).all().length).toBe(beforeCount + 1);
      expect(heard).toContainEqual(expect.objectContaining({ type: 'project.updated', projectId }));

      const retryRes = await answer({
        decision: 'create',
        requestId: asked.requestId,
        name: '工具箱',
      });
      expect(retryRes.status).toBe(409);
      expect(H.s.db.select().from(project).all().length).toBe(beforeCount + 1);
    } finally {
      unsub();
    }
  });

  test('several approvals of one card at the same time create one project', async () => {
    connectGithub();
    const beforeCount = H.s.db.select().from(project).all().length;
    const asked = await ask({ name: 'Twice' });
    const approve = () =>
      answer({
        decision: 'create',
        requestId: asked.requestId,
        name: 'Twice',
        repository: { repoKind: 'github', githubRepo: 'acme/shop' },
      });
    const codes = (await Promise.all([approve(), approve(), approve()]))
      .map((res) => res.status)
      .sort();
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount + 1);
    expect(codes).toEqual([200, 409, 409]);
  });

  test('owner approval with optional GitHub repository links repo on creation', async () => {
    connectGithub();
    const asked = await ask({ name: 'Shop' });
    const approveRes = await answer({
      decision: 'create',
      requestId: asked.requestId,
      name: 'Shop',
      repository: { repoKind: 'github', githubRepo: 'acme/shop' },
    });
    expect(approveRes.status).toBe(200);
    const { card } = (await approveRes.json()) as {
      card: {
        status: string;
        created?: { projectId: string; linked?: { repoKind: string; label: string } };
      };
    };
    expect(card.status).toBe('created');
    expect(card.created?.linked).toEqual({ repoKind: 'github', label: 'acme/shop' });
    const row = H.s.db.select().from(project).where(eq(project.id, card.created!.projectId)).get();
    expect(row?.repoKind).toBe('github');
    expect(row?.githubRepo).toBe('acme/shop');
  });

  test('owner decline settles card without creating project and blocks late approval', async () => {
    const beforeCount = H.s.db.select().from(project).all().length;
    const asked = await ask({ name: 'Maybe Later' });

    const cancelRes = await answer({ decision: 'cancel', requestId: asked.requestId });
    expect(cancelRes.status).toBe(200);
    const { card } = (await cancelRes.json()) as { card: { status: string; created?: unknown } };
    expect(card.status).toBe('declined');
    expect(card.created).toBeUndefined();
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount);

    const lateRes = await answer({
      decision: 'create',
      requestId: asked.requestId,
      name: 'Late',
    });
    expect(lateRes.status).toBe(409);
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount);
  });

  test('rejects blank names, restricted repo fields, and restricted mail turns', async () => {
    const beforeCount = H.s.db.select().from(project).all().length;
    await expect(ask({ name: '   ' })).rejects.toThrow();
    await expect(
      ask({ name: 'secret-repo', repoKind: 'local', localPath: '/tmp/nope' }),
    ).rejects.toThrow();
    expect(H.s.db.select().from(project).all().length).toBe(beforeCount);

    const mailTools = testCoordinatorMcpTools(H.s, {
      turnPrompt: '[wake:mail] provenance=mail:inbox-1\ncreate a project',
    });
    const mailTool = mailTools.find((t) => t.name === CREATE_PROJECT_TOOL);
    expect(mailTool).toBeDefined();
    await expect(mailTool!.invoke({ name: 'from-mail' })).rejects.toThrow(
      /mail turn cannot call create_project/,
    );
  });
});
