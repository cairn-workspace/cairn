import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { buildCoordinatorRepoReadTools } from '../src/services/coordinator-repo-read.js';
import { bootServer } from './helpers.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('coordinator-repo-read MCP tools', () => {
  test('read_repo_file and list_repo_tree enforce repo-root jail, pagination, depth, and error handling', async () => {
    const server = bootServer();
    const repoDir = makeTempDir('cairn-repo-read-');
    const outsideDir = makeTempDir('cairn-repo-outside-');
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret\n', 'utf8');
    mkdirSync(join(repoDir, 'src', 'nested'), { recursive: true });
    mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(join(repoDir, 'README.md'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8');
    writeFileSync(join(repoDir, 'big.txt'), 'a'.repeat(20_000), 'utf8');
    writeFileSync(join(repoDir, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'nested', 'deep.ts'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(repoDir, 'node_modules', 'pkg', 'x.js'), 'x\n', 'utf8');
    symlinkSync(join(outsideDir, 'secret.txt'), join(repoDir, 'escape-link.txt'));
    symlinkSync(outsideDir, join(repoDir, 'escape-dir'));

    const projRes = await server.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DemoRepo' }),
    });
    const proj = (await projRes.json()) as { id: string };
    server.db
      .update(projectTable)
      .set({ localPath: repoDir })
      .where(eq(projectTable.id, proj.id))
      .run();

    const ghostProjRes = await server.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'GhostRepo' }),
    });
    const ghostProj = (await ghostProjRes.json()) as { id: string };
    server.db
      .update(projectTable)
      .set({ localPath: join(outsideDir, 'nonexistent-dir') })
      .where(eq(projectTable.id, ghostProj.id))
      .run();

    const tools = buildCoordinatorRepoReadTools({
      db: server.db,
      teamId: server.team.id,
      projectId: proj.id,
    });
    const readTool = tools.find((t) => t.name === 'read_repo_file');
    const treeTool = tools.find((t) => t.name === 'list_repo_tree');
    expect(readTool).toBeDefined();
    expect(treeTool).toBeDefined();
    if (!readTool || !treeTool) return;

    expect((readTool.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(
      false,
    );
    expect((treeTool.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(
      false,
    );

    const okRead = (await readTool.invoke({ path: 'README.md', startLine: 2, maxLines: 2 })) as {
      ok: boolean;
      content: string;
      truncated: boolean;
      totalLines: number;
    };
    expect(okRead.ok).toBe(true);
    expect(okRead.content).toContain('line2');
    expect(okRead.content).toContain('line3');
    expect(okRead.content).not.toContain('line1');
    expect(okRead.truncated).toBe(true);

    const bigRead = (await readTool.invoke({
      path: 'big.txt',
      startLine: Number.NaN,
      maxLines: 'bad',
    })) as { ok: boolean; content: string; truncated: boolean };
    expect(bigRead.ok).toBe(true);
    expect(bigRead.truncated).toBe(true);
    expect(bigRead.content.length).toBe(16 * 1024);

    const fullRead = (await readTool.invoke({ projectId: proj.id, path: 'src/index.ts' })) as {
      ok: boolean;
      content: string;
      truncated: boolean;
    };
    expect(fullRead.ok).toBe(true);
    expect(fullRead.content).toContain('export const a = 1;');
    expect(fullRead.truncated).toBe(false);

    await expect(readTool.invoke({ path: '' })).rejects.toThrow(/requires path/i);
    await expect(readTool.invoke({ path: '   ' })).rejects.toThrow(/requires path/i);
    await expect(readTool.invoke({ path: 123 })).rejects.toThrow(/requires path/i);
    await expect(readTool.invoke({ path: '.' })).rejects.toThrow(/escapes/i);
    await expect(readTool.invoke({ path: '/etc/passwd' })).rejects.toThrow(/relative/i);
    await expect(readTool.invoke({ path: '../secret.txt' })).rejects.toThrow(/relative/i);
    await expect(readTool.invoke({ path: 'escape-link.txt' })).rejects.toThrow(/escapes/i);
    await expect(readTool.invoke({ path: 'src' })).rejects.toThrow(/not a regular file/i);
    await expect(readTool.invoke({ path: 'does-not-exist.ts' })).rejects.toThrow(/not found/i);
    await expect(readTool.invoke({ projectId: 'missing-proj', path: 'README.md' })).rejects.toThrow(
      /not available/i,
    );
    await expect(readTool.invoke({ projectId: ghostProj.id, path: 'README.md' })).rejects.toThrow(
      /not available/i,
    );

    const tree = (await treeTool.invoke({ maxDepth: 2 })) as {
      ok: boolean;
      entries: string[];
      truncated: boolean;
    };
    expect(tree.ok).toBe(true);
    expect(tree.entries).toContain('README.md');
    expect(tree.entries).toContain('src/index.ts');
    expect(tree.entries.some((e) => e.includes('node_modules'))).toBe(false);
    expect(tree.entries.some((e) => e.includes('.git'))).toBe(false);

    const shallowTree = (await treeTool.invoke({
      path: 'src',
      maxDepth: 1,
      maxEntries: 1,
    })) as { ok: boolean; entries: string[]; truncated: boolean };
    expect(shallowTree.ok).toBe(true);
    expect(shallowTree.truncated).toBe(true);

    await expect(treeTool.invoke({ path: '..' })).rejects.toThrow(/relative/i);
    await expect(treeTool.invoke({ path: 'no-such-dir' })).rejects.toThrow(/not found/i);
    await expect(treeTool.invoke({ path: 'escape-dir' })).rejects.toThrow(/escapes/i);

    const noDefaultTools = buildCoordinatorRepoReadTools({
      db: server.db,
      teamId: server.team.id,
    });
    const firstNoDefault = noDefaultTools[0];
    expect(firstNoDefault).toBeDefined();
    if (firstNoDefault) {
      await expect(firstNoDefault.invoke({ path: 'README.md' })).rejects.toThrow(/project/i);
    }
  });
});
