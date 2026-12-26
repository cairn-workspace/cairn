import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { bootServer } from './helpers.js';
import { testCoordinatorMcpTool, testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('coordinator create_project MCP tool', () => {
  test('creates a name-only project and returns its record and settingsUrl', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s);
    const createTool = tools.find((tool) => tool.name === 'create_project');
    expect(createTool).toBeDefined();

    const result = (await createTool!.invoke({ name: '小工具' })) as {
      ok: boolean;
      project?: { id: string; name: string; repoKind: string | null };
      settingsUrl?: string;
    };
    expect(result.ok).toBe(true);
    expect(result.project?.name).toBe('小工具');
    expect(result.project?.repoKind).toBeUndefined();
    expect(result.settingsUrl).toBe(
      `/app/project/${encodeURIComponent(result.project!.id)}/settings`,
    );

    const row = s.db.select().from(project).where(eq(project.id, result.project!.id)).get();
    expect(row).toBeDefined();
    expect(row?.name).toBe('小工具');
    expect(row?.teamId).toBe(s.team.id);
    expect(row?.repoKind).toBeNull();
    expect(row?.githubRepo).toBeNull();
    expect(row?.localPath).toBeNull();
    expect(row?.localMachineId).toBeNull();
  });

  test('open windows hear about a project the Coordinator makes or renames', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const heard: unknown[] = [];
    disposables.push(
      s.hub.subscribe(s.team.id, {
        send: async (event) => {
          heard.push(event);
        },
      }),
    );
    const { project: made } = (await testCoordinatorMcpTool(s, 'create_project').invoke({
      name: '小工具',
    })) as { project: { id: string } };
    const told = { type: 'project.updated', projectId: made.id };
    expect(heard).toEqual([expect.objectContaining(told)]);

    await testCoordinatorMcpTool(s, 'update_project').invoke({
      projectId: made.id,
      name: '工具箱',
    });
    expect(heard).toEqual([expect.objectContaining(told), expect.objectContaining(told)]);
  });

  test('rejects blank names and restricted repo fields without creating a project', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s);
    const createTool = tools.find((tool) => tool.name === 'create_project');
    expect(createTool).toBeDefined();

    const beforeCount = s.db.select().from(project).all().length;

    const blankRes = (await createTool!.invoke({ name: '   ' })) as {
      ok: boolean;
      error?: string;
    };
    expect(blankRes.ok).toBe(false);
    expect(typeof blankRes.error).toBe('string');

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
