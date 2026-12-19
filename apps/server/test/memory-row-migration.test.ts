import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { agentMemory } from '../src/db/schema.js';
import {
  deleteMemoryDocument,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import {
  migratedMemoryRowIds,
  migrateRowMemoryToFiles,
} from '../src/services/memory/memory-migrate-files.js';

function readTeamMigrationReport(dataDir: string, teamId: string) {
  return JSON.parse(
    readFileSync(
      join(dataDir, 'memory', 'teams', teamId, 'team', '.migration', 'migration-complete.json'),
      'utf8',
    ),
  ) as { rowFiles: Record<string, string>; versions: number };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-migrate-'));
  const db = openMemoryDb();
  cleanups.push(() => {
    (db as unknown as { $client: { close(): void } }).$client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { db, dataDir, deps: { db, dataDir }, teamId: 'team-migrate' };
}

describe('row memory to Markdown migration', () => {
  test('exports indexes, memory files, retained history, and scratchpads idempotently', () => {
    const f = fixture();
    const scope = { teamId: f.teamId, projectId: null };
    f.db
      .insert(agentMemory)
      .values([
        {
          id: 'idx-row',
          agentId: f.teamId,
          teamId: f.teamId,
          title: 'MEMORY.md',
          content: '- [deploy](deploy.md)',
          layer: 'core',
          createdAt: 1,
          updatedAt: 3,
          history: [{ title: 'MEMORY.md', content: '- old index', updatedAt: 1 }],
        },
        {
          id: 'topic-row',
          agentId: f.teamId,
          teamId: f.teamId,
          title: 'deploy.md',
          content: 'release instructions with sk-abcdefghijklmnopqrstuvwxyz',
          layer: 'searchable',
          createdAt: 1,
          updatedAt: 2,
          history: [{ title: 'deploy.md', content: 'old release instructions', updatedAt: 1 }],
        },
        {
          id: 'scratch-row',
          agentId: 'worker-1',
          teamId: f.teamId,
          title: 'scratch',
          content: 'temporary worker note',
          layer: 'scratchpad',
          independent: true,
          threadId: 'thread-1',
          createdAt: 1,
          updatedAt: 2,
        },
      ])
      .run();

    const first = migrateRowMemoryToFiles(f.deps, { teamId: f.teamId });
    expect(first.conflicts).toBe(0);
    expect(first.files).toBeGreaterThanOrEqual(2);
    expect(readMemoryDocument(f.dataDir, scope, 'MEMORY.md')?.content).toBe(
      '- [deploy](deploy.md)',
    );
    const topic = readMemoryDocument(f.dataDir, scope, 'memory/deploy.md');
    expect(topic?.content).toContain('[REDACTED]');
    expect(topic?.content).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    const report = readTeamMigrationReport(f.dataDir, f.teamId);
    expect(report.rowFiles['idx-row']).toBe('MEMORY.md');
    expect(report.rowFiles['topic-row']).toBe('memory/deploy.md');
    expect(migratedMemoryRowIds(f.dataDir, f.teamId).has('topic-row')).toBe(true);

    const agentScope = { teamId: f.teamId, agentId: 'worker-1' };
    const month = new Date().toISOString().slice(0, 7);
    const journal = readMemoryDocument(f.dataDir, agentScope, `journal/${month}.md`);
    expect(journal?.content).toContain('temporary worker note');

    const before = readFileSync(
      join(f.dataDir, 'memory', 'teams', f.teamId, 'team', '.migration', 'migration-complete.json'),
      'utf8',
    );
    const second = migrateRowMemoryToFiles(f.deps, { teamId: f.teamId });
    expect(second.conflicts).toBe(0);
    const after = readFileSync(
      join(f.dataDir, 'memory', 'teams', f.teamId, 'team', '.migration', 'migration-complete.json'),
      'utf8',
    );
    expect(JSON.parse(after).rowFiles).toEqual(JSON.parse(before).rowFiles);
    expect(existsSync(join(f.dataDir, 'memory', 'teams', f.teamId, 'team', 'MEMORY.md'))).toBe(
      true,
    );
  });

  test('a conflicting memory-index row id stays settled: no rerun, no resurrection, no versions', () => {
    const f = fixture();
    const scope = { teamId: f.teamId, projectId: null };
    const rowId = 'memory-index:markdown:0194-uuid';
    writeMemoryDocumentAtomic(f.deps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'owner wrote this',
      actor: 'owner',
    });
    f.db
      .insert(agentMemory)
      .values({
        id: rowId,
        agentId: f.teamId,
        teamId: f.teamId,
        title: 'MEMORY.md',
        content: 'stale sqlite index',
        layer: 'core',
        createdAt: 1,
        updatedAt: 2,
        history: [{ title: 'MEMORY.md', content: 'older stale', updatedAt: 1 }],
      })
      .run();
    const first = migrateRowMemoryToFiles(f.deps, { teamId: f.teamId });
    expect(first.conflicts).toBe(1);
    expect(readTeamMigrationReport(f.dataDir, f.teamId).versions).toBe(0);
    expect(migratedMemoryRowIds(f.dataDir, f.teamId).has(rowId)).toBe(true);
    deleteMemoryDocument(f.deps, { scope, relPath: 'MEMORY.md', actor: 'owner' });
    migrateRowMemoryToFiles(f.deps, { teamId: f.teamId });
    expect(readMemoryDocument(f.dataDir, scope, 'MEMORY.md')).toBeNull();
    expect(readTeamMigrationReport(f.dataDir, f.teamId).versions).toBe(0);
  });
});
