import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { readMemoryDocument } from '../src/services/memory-files.js';
import { executeMemoryWriteTool } from '../src/services/memory-tools-vnext.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer } from './helpers.js';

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
    machineHub: { isConnected: () => false, sendToMachine: () => false },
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
  const readVersion = async (query = 'Memory') => {
    const result = (await tool('memory_search').invoke({ query })) as {
      results: Array<{ path: string; version: string }>;
    };
    const hit = result.results.find((row) => row.path === 'MEMORY.md');
    if (hit === undefined) throw new Error('MEMORY.md is not searchable');
    return hit.version;
  };
  return { s, scope, tool, ownerWrite, readVersion };
}

describe('coordinator memory_write version check', () => {
  test('a write based on a stale read leaves the owner edit in place and asks for a re-read', async () => {
    const { s, scope, tool, ownerWrite, readVersion } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nalpha owner line\n' });
    const readVersionValue = await readVersion();
    ownerWrite({
      op: 'replace',
      path: 'MEMORY.md',
      baseVersion: readVersionValue,
      text: '# Memory\nowner edit survives\n',
    });

    const write = tool('memory_write');
    await expect(
      Promise.resolve(
        write.invoke({
          action: 'update',
          path: 'MEMORY.md',
          content: '# Memory\ncoordinator rewrite\n',
          baseVersion: readVersionValue,
        }),
      ),
    ).rejects.toThrow(/read it again and redo the change/);

    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\nowner edit survives\n',
    );
  });

  test('a write based on the version just read still succeeds', async () => {
    const { s, scope, tool, ownerWrite, readVersion } = setup();
    ownerWrite({ op: 'create_file', path: 'MEMORY.md', text: '# Memory\nalpha owner line\n' });
    const version = await readVersion();

    const result = (await tool('memory_write').invoke({
      action: 'update',
      path: 'MEMORY.md',
      content: '# Memory\ncoordinator rewrite\n',
      baseVersion: version,
    })) as { changed: boolean };

    expect(result.changed).toBe(true);
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '# Memory\ncoordinator rewrite\n',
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
});
