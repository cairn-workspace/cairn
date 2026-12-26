import { createProjectCardOf } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, project } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { answerCreateProjectCard } from '../src/services/coordinator/project-create-cards.js';
import { bootServer, seedRoute } from './helpers.js';
import { testCoordinatorMcpTool, testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function answerDepsOf(s: ReturnType<typeof bootServer>) {
  return {
    ...s.svc,
    db: s.db,
    box: s.ctx.secretBox,
    hub: s.hub,
    convHub: s.ctx.convHub,
    reposDir: s.ctx.reposDir,
    attachmentsDir: s.ctx.attachmentsDir,
    homeDir: s.ctx.homeDir,
    dataDir: s.ctx.dataDir,
    skillsDir: s.ctx.skillsDir,
    resolveWorkspacesDir: () => s.ctx.workspacesDir,
    oauthClient: s.ctx.oauthClient,
  };
}

describe('coordinator create_project MCP tool', () => {
  test('posts a confirmation card without creating a project, then creates on owner approval', async () => {
    const s = bootServer({});
    seedRoute(s, 'coordinator');
    const thread = coordinatorThreadRow(
      { db: s.db, hub: s.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id),
    );
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s, { threadId: thread.id });
    const createTool = tools.find((tool) => tool.name === 'create_project');
    expect(createTool).toBeDefined();

    const result = (await createTool!.invoke({ name: '小工具' })) as {
      ok: boolean;
      pending?: boolean;
      status?: string;
      requestId?: string;
      suggestedName?: string;
    };
    expect(result.ok).toBe(true);
    expect(result.pending).toBe(true);
    expect(result.status).toBe('waiting');
    expect(result.suggestedName).toBe('小工具');
    expect(s.db.select().from(project).all()).toHaveLength(0);

    const cardRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, result.requestId!))
      .get();
    expect(createProjectCardOf(cardRow?.content)?.status).toBe('waiting');

    const approved = await answerCreateProjectCard(
      answerDepsOf(s),
      s.team.id,
      { decision: 'create', requestId: result.requestId!, name: '小工具' },
      null,
    );
    expect(approved.status).toBe('created');
    const row = s.db
      .select()
      .from(project)
      .where(eq(project.id, approved.created!.projectId))
      .get();
    expect(row).toBeDefined();
    expect(row?.name).toBe('小工具');
    expect(row?.teamId).toBe(s.team.id);
    expect(row?.repoKind).toBeNull();
    expect(row?.githubRepo).toBeNull();
    expect(row?.localPath).toBeNull();
    expect(row?.localMachineId).toBeNull();
  });

  test('open windows hear about a project created via approval card or renamed', async () => {
    const s = bootServer({});
    seedRoute(s, 'coordinator');
    const thread = coordinatorThreadRow(
      { db: s.db, hub: s.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id),
    );
    disposables.push(() => s.dispose());
    const heard: unknown[] = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (event) => {
          heard.push(event);
        },
      }),
    );
    const posted = (await testCoordinatorMcpTool(s, 'create_project', {
      threadId: thread.id,
    }).invoke({
      name: '小工具',
    })) as { requestId: string };
    const approved = await answerCreateProjectCard(
      answerDepsOf(s),
      s.team.id,
      { decision: 'create', requestId: posted.requestId, name: '小工具' },
      null,
    );
    const projectId = approved.created!.projectId;
    const told = { type: 'project.updated', projectId };
    expect(
      heard.some((event) => JSON.stringify(event).includes(JSON.stringify(told).slice(1, -1))),
    ).toBe(true);

    await testCoordinatorMcpTool(s, 'update_project').invoke({
      projectId,
      name: '工具箱',
    });
    expect(
      heard.filter(
        (event) =>
          (event as { type?: string; projectId?: string }).type === 'project.updated' &&
          (event as { projectId?: string }).projectId === projectId,
      ).length,
    ).toBeGreaterThanOrEqual(2);
  });

  test('rejects blank names and restricted repo fields without creating a project', async () => {
    const s = bootServer({});
    const thread = coordinatorThreadRow(
      { db: s.db, hub: s.hub, user: s.user },
      ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id),
    );
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s, { threadId: thread.id });
    const createTool = tools.find((tool) => tool.name === 'create_project');
    expect(createTool).toBeDefined();

    const beforeCount = s.db.select().from(project).all().length;

    await expect(createTool!.invoke({ name: '   ' })).rejects.toMatchObject({ status: 400 });

    const restrictedRes = (await createTool!.invoke({
      name: 'secret-repo',
      repoKind: 'local',
      localPath: '/tmp/nope',
    })) as {
      ok: boolean;
      restricted?: boolean;
      restrictedFields?: string[];
    };
    expect(restrictedRes.ok).toBe(false);
    expect(restrictedRes.restricted).toBe(true);
    expect(restrictedRes.restrictedFields).toEqual(
      expect.arrayContaining(['repoKind', 'localPath']),
    );

    expect(s.db.select().from(project).all().length).toBe(beforeCount);
  });

  test('refuses create_project during restricted mail turns', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s, {
      turnPrompt: '[wake:mail] provenance=mail:inbox-1\ncreate a project',
    });
    const createTool = tools.find((tool) => tool.name === 'create_project');
    expect(createTool).toBeDefined();
    await expect(createTool!.invoke({ name: 'from-mail' })).rejects.toThrow(
      /mail turn cannot call create_project/,
    );
  });
});
