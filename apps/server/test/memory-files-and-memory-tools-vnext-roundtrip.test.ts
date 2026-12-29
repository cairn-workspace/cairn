import { join } from 'node:path';
import { McpResultGate } from '@cairn/oar-runtime';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_REMOVED_FILE,
  readMemoryDocument,
} from '../src/services/memory/memory-files.js';
import {
  executeMemoryWriteTool,
  MEMORY_TOPIC_MAX_BYTES,
} from '../src/services/memory/memory-tools-vnext.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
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
    machineHub: {
      connectionId: () => undefined,
      isConnected: () => false,
      onDisconnect: () => () => {},
      sendToMachine: () => false,
    },
    secretBox: s.secretBox,
    teamId: s.team.id,
    sessionId: 'coord-memory-closed-loop',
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
  return { s, scope, tool };
}

async function readAllThrough8KbGate(
  memorySearchInvoke: (args: Record<string, unknown>) => unknown,
  path: string,
): Promise<{ content: string; version: string; pages: number }> {
  const gate = new McpResultGate({ maxResultBytes: 8 * 1024 });
  const chunks: string[] = [];
  let cursor: string | undefined;
  let version = '';
  let pages = 0;

  for (let i = 0; i < 64; i += 1) {
    const raw = await Promise.resolve(
      memorySearchInvoke({
        action: 'read',
        path,
        ...(cursor !== undefined ? { cursor } : {}),
      }),
    );
    const serialized = JSON.stringify(raw);
    const gated = gate.gate('memory_search', serialized);
    expect(gated.gated).toBe(false);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    const page = raw as {
      content: string;
      version: string;
      nextCursor: string | null;
    };
    if (version === '') version = page.version;
    expect(page.version).toBe(version);
    chunks.push(page.content);
    pages += 1;
    if (page.nextCursor === null) {
      return { content: chunks.join(''), version, pages };
    }
    cursor = page.nextCursor;
  }
  throw new Error('memory_search pagination exceeded 64 pages');
}

describe('memory closed-loop round-trip under 8KB MCP gate', () => {
  test('property: arbitrary multi-line and single-line documents round-trip losslessly under 8KB gate', async () => {
    const { s, scope, tool } = setup();
    const memorySearch = tool('memory_search');
    const docsCreated = { count: 0 };

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom(
            'a'.repeat(600),
            '中'.repeat(300),
            '🚀'.repeat(250),
            '"\\\n'.repeat(220),
            'b\n'.repeat(300),
          ),
          { minLength: 10, maxLength: 20 },
        ),
        async (chars) => {
          const idx = docsCreated.count;
          docsCreated.count += 1;
          const relPath = `memory/prop-${idx}.md`;
          const docContent = chars.join('');
          executeMemoryWriteTool(
            { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: null },
            { op: 'create_file', path: relPath, text: docContent, actor: 'owner' },
          );
          const stored = readMemoryDocument(s.dataDir, scope, relPath);
          expect(stored).not.toBeNull();
          const roundTrip = await readAllThrough8KbGate(memorySearch.invoke, relPath);
          expect(roundTrip.content).toBe(stored?.content);
          expect(roundTrip.version).toBe(stored?.sha256);
        },
      ),
      { numRuns: 10 },
    );
  });

  test('24KB MEMORY.md and 20KB single-line topic file stay under 8KB per page and support append + patch', async () => {
    const { s, scope, tool } = setup();
    const memorySearch = tool('memory_search');
    const memoryWrite = tool('memory_write');

    const lines = Array.from(
      { length: 180 },
      (_, i) => `- 规则_${i + 1}: 中文记忆内容${'x'.repeat(100)}`,
    );
    const bigIndex = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(bigIndex, 'utf8')).toBeGreaterThan(20 * 1024);
    expect(Buffer.byteLength(bigIndex, 'utf8')).toBeLessThan(MEMORY_INDEX_MAX_BYTES);

    await Promise.resolve(
      memoryWrite.invoke({ action: 'create', path: 'MEMORY.md', content: bigIndex }),
    );
    const readIndex = await readAllThrough8KbGate(memorySearch.invoke, 'MEMORY.md');
    expect(readIndex.pages).toBeGreaterThanOrEqual(3);
    expect(readIndex.content).toBe(bigIndex);

    const appended = (await Promise.resolve(
      memoryWrite.invoke({
        action: 'append',
        path: 'MEMORY.md',
        content: '- 新规则：每次合并后必须自动验收。',
      }),
    )) as { changed: boolean; version: string };
    expect(appended.changed).toBe(true);

    const patched = (await Promise.resolve(
      memoryWrite.invoke({
        action: 'patch',
        path: 'MEMORY.md',
        oldText: '- 新规则：每次合并后必须自动验收。',
        newText: '- 新规则：每次合并后必须自动验收并在运行中实测。',
        baseVersion: appended.version,
      }),
    )) as { changed: boolean; version: string };
    expect(patched.changed).toBe(true);
    const diskIndex = readMemoryDocument(s.dataDir, scope, 'MEMORY.md');
    expect(diskIndex?.content).toContain('- 新规则：每次合并后必须自动验收并在运行中实测。');
    expect(diskIndex?.sha256).toBe(patched.version);

    const singleLineTopic = '单行🚀记忆'.repeat(1_800);
    await Promise.resolve(
      memoryWrite.invoke({
        action: 'create',
        path: 'memory/single-line.md',
        content: singleLineTopic,
      }),
    );
    const readTopic = await readAllThrough8KbGate(memorySearch.invoke, 'memory/single-line.md');
    expect(readTopic.content).toBe(singleLineTopic);
    expect(readTopic.pages).toBeGreaterThanOrEqual(3);
  });

  test('post-write MEMORY.md rotation enforces 200 lines while keeping protected owner lines and warning when over limit', async () => {
    const { s, scope, tool } = setup();
    const memoryWrite = tool('memory_write');
    const deps = { db: s.db, dataDir: s.dataDir, teamId: s.team.id, projectId: null };

    const ownerRule = '- 保护规则：禁止跳过门禁直接推 main';
    executeMemoryWriteTool(deps, {
      op: 'create_file',
      path: 'MEMORY.md',
      text: `${ownerRule}\n`,
      actor: 'owner',
    });

    const bulkUnprotected = Array.from(
      { length: 220 },
      (_, i) => `- log_${String(i).padStart(3, '0')}: compact note`,
    ).join('\n');
    const withUnprotected = (await Promise.resolve(
      memoryWrite.invoke({
        action: 'append',
        path: 'MEMORY.md',
        content: bulkUnprotected,
      }),
    )) as { rotated?: boolean; warning?: string };

    expect(withUnprotected.rotated).toBe(true);
    const afterLineRotate = readMemoryDocument(s.dataDir, scope, 'MEMORY.md');
    expect(afterLineRotate).not.toBeNull();
    expect(afterLineRotate?.content).toContain(ownerRule);
    const lineCountAfter = afterLineRotate!.content.trimEnd().split('\n').length;
    expect(lineCountAfter).toBeLessThanOrEqual(MEMORY_INDEX_MAX_LINES);
    const trash = readMemoryDocument(s.dataDir, scope, MEMORY_REMOVED_FILE);
    expect(trash?.content).not.toContain(ownerRule);
    expect(trash?.content).toContain('log_000');

    const protectedOverLimit = Array.from(
      { length: 210 },
      (_, i) => `- owner_pinned_${i}: fixed rule`,
    ).join('\n');
    const protectedWrite = executeMemoryWriteTool(deps, {
      op: 'append_index',
      text: protectedOverLimit,
      actor: 'owner',
    }) as { warning?: string };
    expect(protectedWrite.warning).toContain('200 lines');
    expect(readMemoryDocument(s.dataDir, scope, 'MEMORY.md')?.content).toContain('owner_pinned_0');

    await expect(
      Promise.resolve(
        memoryWrite.invoke({
          action: 'create',
          path: 'memory/too-big-topic.md',
          content: 'a'.repeat(MEMORY_TOPIC_MAX_BYTES + 100),
        }),
      ),
    ).rejects.toThrowError(HttpError);
  });
  test('memory_search returns bounded-scan and abstention guidance across search, list, and read', async () => {
    const { tool } = setup();
    const memoryWrite = tool('memory_write');
    const memorySearch = tool('memory_search');
    await Promise.resolve(
      memoryWrite.invoke({
        action: 'create',
        path: 'memory/build-host.md',
        content: '# Build Host\n- host: build-01.internal\n- ram: 64GB\n',
      }),
    );

    const miss = (await Promise.resolve(
      memorySearch.invoke({ action: 'search', query: 'unrecorded-serial-token' }),
    )) as { results: unknown[]; hint?: string };
    expect(miss.results).toHaveLength(0);
    expect(miss.hint).toContain('stop searching');

    const hit = (await Promise.resolve(
      memorySearch.invoke({ action: 'search', query: 'build-01.internal' }),
    )) as { results: unknown[]; guidance?: string };
    expect(hit.results.length).toBeGreaterThan(0);
    expect(hit.guidance).toContain('do not quote');

    const listed = (await Promise.resolve(memorySearch.invoke({ action: 'list' }))) as {
      documents: unknown[];
      guidance?: string;
    };
    expect(listed.documents.length).toBeGreaterThan(0);
    expect(listed.guidance).toContain('1-2 documents');

    const read = (await Promise.resolve(
      memorySearch.invoke({ action: 'read', path: 'memory/build-host.md' }),
    )) as { content: string; guidance?: string };
    expect(read.content).toContain('64GB');
    expect(read.guidance).toContain('Answer only the specific fact asked');
  });
});
