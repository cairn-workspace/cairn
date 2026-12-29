import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { readMemoryDocument, replaceMemoryDocument } from '../src/services/memory/memory-files.js';
import {
  executeMemoryWriteTool,
  memoryDocumentStableId,
} from '../src/services/memory/memory-tools-vnext.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, req } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function setup() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store,
    machineHub: {
      connectionId: () => undefined,
      isConnected: () => false,
      onDisconnect: () => () => {},
      sendToMachine: () => false,
    },
    secretBox: s.secretBox,
    teamId: s.team.id,
    sessionId: 'coordinator-memory-stale',
    projectId: null,
    dataDir: s.dataDir,
    attachmentsDir: s.attachmentsDir,
  });
  const tool = (name: string) => {
    const found = tools.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`missing tool ${name}`);
    return found;
  };
  const scope = { teamId: s.team.id, projectId: null };
  const ownerWrite = (params: Record<string, unknown>) =>
    executeMemoryWriteTool(
      { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: null },
      { actor: 'owner', ...params },
    );
  const searchVersion = async (query: string, path: string) => {
    const result = (await tool('memory_search').invoke({ query })) as {
      results: Array<{ path: string; version: string }>;
    };
    const hit = result.results.find((row) => row.path === path);
    if (hit === undefined) throw new Error(`${path} is not searchable`);
    return hit.version;
  };
  const readDocument = async (path = 'MEMORY.md') =>
    (await tool('memory_search').invoke({ action: 'read', path })) as {
      action: string;
      content: string;
      version: string;
      nextCursor: string | null;
    };
  return { s, scope, tool, ownerWrite, searchVersion, readDocument };
}

describe('coordinator memory_write version check', () => {
  test('a coordinator rewrite that drops an owner-written line conflicts and leaves it on disk', async () => {
    const { s, scope, tool, readDocument } = setup();
    replaceMemoryDocument(
      { db: s.db, dataDir: s.ctx.dataDir },
      { scope, relPath: 'MEMORY.md', content: '' },
    );
    const index = { id: memoryDocumentStableId(scope, 'MEMORY.md') };
    const ownerContent = '- 不要直接推 main';
    const patch = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/memories/${index.id}`, {
      content: ownerContent,
    });
    expect(patch.status).toBe(200);
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(ownerContent);

    const read = await readDocument();
    const write = Promise.resolve(
      tool('memory_write').invoke({
        action: 'update',
        path: 'MEMORY.md',
        content: '- coordinator note\n',
        baseVersion: read.version,
      }),
    );

    await expect(write).rejects.toMatchObject({ status: 409 });
    await expect(write).rejects.toThrow(/protected owner line[\s\S]*- 不要直接推 main/);
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(ownerContent);
  });

  test('a write based on a stale read leaves the owner edit in place and asks for a re-read', async () => {
    const { s, scope, tool, ownerWrite, searchVersion } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nalpha owner line\n' });
    const readVersion = await searchVersion('alpha', 'MEMORY.md');
    ownerWrite({
      op: 'replace',
      path: 'MEMORY.md',
      baseVersion: readVersion,
      text: '# Memory\nowner edit survives\n',
    });

    const write = tool('memory_write');
    await expect(
      Promise.resolve(
        write.invoke({
          action: 'update',
          path: 'MEMORY.md',
          content: '# Memory\ncoordinator rewrite\n',
          baseVersion: readVersion,
        }),
      ),
    ).rejects.toThrow(/read it again and redo the change/);

    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\nowner edit survives\n',
    );
  });

  test('a write based on the version just read still succeeds', async () => {
    const { s, scope, tool, ownerWrite, readDocument } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nalpha owner line\n' });
    const read = await readDocument();

    const result = (await tool('memory_write').invoke({
      action: 'update',
      path: 'MEMORY.md',
      content: `${read.content}coordinator rewrite\n`,
      baseVersion: read.version,
    })) as { changed: boolean };

    expect(result.changed).toBe(true);
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\nalpha owner line\ncoordinator rewrite\n',
    );
  });

  test('a write of an existing file without the read version is refused', async () => {
    const { s, scope, tool, ownerWrite } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nalpha owner line\n' });

    await expect(
      Promise.resolve(
        tool('memory_write').invoke({
          action: 'write',
          path: 'MEMORY.md',
          content: '# Memory\ncoordinator rewrite\n',
        }),
      ),
    ).rejects.toThrow(/read it first and redo the change/);

    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\nalpha owner line\n',
    );
  });

  test('a versioned write does not recreate a file the owner deleted', async () => {
    const { s, scope, tool, ownerWrite, searchVersion } = setup();
    ownerWrite({ op: 'create_file', path: 'memory/topic.md', text: '# Topic\nold line\n' });
    const version = await searchVersion('Topic', 'memory/topic.md');
    ownerWrite({ op: 'delete', path: 'memory/topic.md', baseVersion: version });

    await expect(
      Promise.resolve(
        tool('memory_write').invoke({
          action: 'update',
          path: 'memory/topic.md',
          content: '# Topic\nrevived line\n',
          baseVersion: version,
        }),
      ),
    ).rejects.toThrow(/stale memory base for memory\/topic\.md; current missing/);

    expect(readMemoryDocument(s.dataDir, scope, 'memory/topic.md')).toBeNull();
  });

  test('a read returns the full content and the version of that same read', async () => {
    const { s, scope, tool, ownerWrite, readDocument } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nfirst body\n' });
    const first = await readDocument();
    expect(first.action).toBe('read');
    expect(first.content).toBe('# Memory\nfirst body\n');
    expect(first.version).toMatch(/^[0-9a-f]{64}$/);

    ownerWrite({
      op: 'replace',
      path: 'MEMORY.md',
      baseVersion: first.version,
      text: '# Memory\nsecond body\n',
    });
    const second = await readDocument();
    expect(second.content).toBe('# Memory\nsecond body\n');
    expect(second.version).not.toBe(first.version);

    const result = (await tool('memory_write').invoke({
      action: 'update',
      path: 'MEMORY.md',
      content: second.content,
      baseVersion: second.version,
    })) as { changed: boolean };
    expect(result.changed).toBe(false);
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\nsecond body\n',
    );
  });

  test('a paged read refuses a page from a different file version', async () => {
    const { tool, ownerWrite, readDocument } = setup();
    const lines = Array.from({ length: 450 }, (_, index) => `line ${index + 1}`);
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: `${lines.join('\n')}\n` });
    const first = await readDocument();
    expect(first.nextCursor).not.toBeNull();
    expect(first.version).toMatch(/^[0-9a-f]{64}$/);

    ownerWrite({
      op: 'replace',
      path: 'MEMORY.md',
      baseVersion: first.version,
      text: `${['changed first line', ...lines.slice(1)].join('\n')}\n`,
    });

    await expect(
      Promise.resolve(
        tool('memory_search').invoke({
          action: 'read',
          path: 'MEMORY.md',
          cursor: first.nextCursor,
        }),
      ),
    ).rejects.toThrow(/stale memory read for MEMORY\.md; the file changed between pages/);
  });
});
