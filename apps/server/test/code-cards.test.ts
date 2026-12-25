import { type CodeCardContent, codeCardOf, REQUEST_CODE_TOOL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, project } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { compactionStateBlock } from '../src/services/conversations/compaction-state.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { upsertGithubConnection } from '../src/services/integrations/github-connection.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { postProject } from './helpers.js';

registerChiefHarness();

const WHY = '改结账页的按钮';

async function unlinked(name: string): Promise<string> {
  const id = await postProject(H.s.app, name);
  H.s.db
    .update(project)
    .set({ repoKind: null, githubRepo: null, localPath: null, repositories: null })
    .where(eq(project.id, id))
    .run();
  return id;
}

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
    sessionId: 'coord-code-test',
    threadId: H.threadId,
    projectId: null,
    attachmentsDir: H.s.attachmentsDir,
    dataDir: H.s.dataDir,
    turnOwnerMessageIds: () => ['owner-msg-1'],
  }).find((item) => item.name === REQUEST_CODE_TOOL);
  if (tool === undefined) throw new Error(`the Coordinator is not offered ${REQUEST_CODE_TOOL}`);
  return Promise.resolve()
    .then(() => tool.invoke(params))
    .then((result) => result as { requestId: string; status: string });
}

const answer = (body: Record<string, unknown>) =>
  H.s.app.request(`/api/teams/${H.teamId}/code-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const card = (requestId: string): CodeCardContent | null =>
  codeCardOf(
    H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()?.content,
  );
const wakes = () =>
  H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .all()
    .map((row) => row.content);
const repoOf = (id: string) =>
  H.s.db.select().from(project).where(eq(project.id, id)).get()?.repoKind;

describe('request_project_code', () => {
  test('puts one waiting card in the conversation and survives compaction', async () => {
    const projectId = await unlinked('shop');
    const asked = await ask({ projectId, description: WHY });
    expect(card(asked.requestId)).toMatchObject({
      status: 'waiting',
      projectId,
      projectName: 'shop',
      description: WHY,
      askedFor: ['owner-msg-1'],
    });
    expect((await ask({ projectId, description: WHY })).requestId).toBe(asked.requestId);
    expect(wakes()).toEqual([]);
    expect(compactionStateBlock(H.s.db, { teamId: H.teamId, threadId: H.threadId })).toContain(WHY);
  });

  test('refuses a project that already has code or does not exist', async () => {
    const linked = await postProject(H.s.app, 'linked');
    H.s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'acme/shop' })
      .where(eq(project.id, linked))
      .run();
    await expect(ask({ projectId: linked, description: WHY })).rejects.toThrow(/already has code/);
    await expect(ask({ projectId: 'nope', description: WHY })).rejects.toThrow(/./);
  });

  test('a link reaches the project, settles the card and wakes the Coordinator', async () => {
    const projectId = await unlinked('shop');
    connectGithub();
    const { requestId } = await ask({ projectId, description: WHY });
    const res = await answer({
      decision: 'link',
      requestId,
      repository: { repoKind: 'github', githubRepo: 'https://github.com/acme/shop' },
    });
    expect(await res.json()).toMatchObject({
      card: { status: 'linked', linked: { repoKind: 'github', label: 'acme/shop' } },
    });
    expect(repoOf(projectId)).toBe('github');
    expect(wakes()).toEqual([expect.stringContaining('The owner linked acme/shop')]);
    expect((await answer({ decision: 'cancel', requestId })).status).toBe(409);
  });

  test('a folder that is not there leaves the card waiting', async () => {
    const projectId = await unlinked('shop');
    const { requestId } = await ask({ projectId, description: WHY });
    const res = await answer({
      decision: 'link',
      requestId,
      repository: { repoKind: 'local', localPath: 'relative/path' },
    });
    expect(res.status).toBe(400);
    expect(card(requestId)?.status).toBe('waiting');
    expect(repoOf(projectId)).toBeNull();
    expect(wakes()).toEqual([]);
  });

  test('a declined card wakes the Coordinator and can still be linked later', async () => {
    const projectId = await unlinked('shop');
    connectGithub();
    const { requestId } = await ask({ projectId, description: WHY });
    expect((await answer({ decision: 'cancel', requestId })).status).toBe(200);
    expect(card(requestId)?.status).toBe('declined');
    expect(wakes()).toEqual([expect.stringContaining('chose not to link')]);
    const repository = { repoKind: 'github', githubRepo: 'acme/shop' };
    expect((await answer({ decision: 'link', requestId, repository })).status).toBe(200);
    expect(card(requestId)?.status).toBe('linked');
  });
});
