import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  MEMORY_REMOVED_FILE,
  MEMORY_REMOVED_RETENTION_MS,
  memoryScopeRoot,
  purgeExpiredRemovedMemorySync,
  readMemoryDocument,
  rotateMemoryFileIfNeededSync,
  softDeleteMemoryDocumentSync,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import { searchMemoryFts } from '../src/services/memory/memory-index.js';
import {
  clearSessionMemoryPrefix,
  resolveSessionMemoryPrompt,
} from '../src/services/memory/memory-prefix-cache.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;

afterEach(() => {
  s?.dispose();
});

describe('W2-C deterministic Markdown memory, prefix freeze, 30d trash & FTS5', () => {
  test('session-start Prompt Cache prefix freeze keeps prefix unchanged and appends mid-session delta at tail (eta#1259)', () => {
    const sessionKey = 'chief-session-freeze-test';
    clearSessionMemoryPrefix(sessionKey);

    const turn1 = resolveSessionMemoryPrompt(sessionKey, [
      { title: 'MEMORY.md', content: 'Rule A\nRule B' },
      { title: '记忆文件', content: '1 个；用 memories 按需读取。' },
    ]);
    expect(turn1.frozen).toBe(false);
    expect(turn1.prefixEntries).toEqual([
      { title: 'MEMORY.md', content: 'Rule A\nRule B' },
      { title: '记忆文件', content: '1 个；用 memories 按需读取。' },
    ]);
    expect(turn1.tailEntries).toEqual([]);

    // Mid-session update: prefix must remain byte-identical, changes appear only at tail
    const turn2 = resolveSessionMemoryPrompt(sessionKey, [
      { title: 'MEMORY.md', content: 'Rule A\nRule B\nRule C (mid-session)' },
      { title: '记忆文件', content: '2 个；用 memories 按需读取。' },
      { title: 'deploy.md', content: 'Use pnpm build' },
    ]);
    expect(turn2.frozen).toBe(true);
    expect(turn2.prefixEntries).toEqual(turn1.prefixEntries);
    expect(turn2.tailEntries).toEqual([
      { title: 'MEMORY.md', content: 'Rule A\nRule B\nRule C (mid-session)' },
      { title: '记忆文件', content: '2 个；用 memories 按需读取。' },
      { title: 'deploy.md', content: 'Use pnpm build' },
    ]);

    clearSessionMemoryPrefix(sessionKey);
  });

  test('deterministic size rotation, 30d _removed.md soft-delete trash (eta#783) & SQLite FTS5 recall on disk', async () => {
    s = bootServer();
    const scope = { teamId: s.team.id, projectId: null, agentId: s.team.id };
    const deps = { db: s.db, dataDir: s.dataDir };
    const t0 = Date.UTC(2026, 0, 1);

    const lines = Array.from(
      { length: 30 },
      (_, i) => `- entry-${i}: deterministic rotation marker_${i}`,
    );
    writeMemoryDocumentAtomic(deps, {
      scope,
      relPath: 'journal/2026-01.md',
      content: `${lines.join('\n')}\n`,
      actor: 'coordinator',
    });

    // FTS5 finds entry-29 before rotation
    const hitsBefore = searchMemoryFts(s.db, {
      teamId: s.team.id,
      query: 'marker_29',
      includeJournal: true,
    });
    expect(hitsBefore.hits.some((h) => h.relPath === 'journal/2026-01.md')).toBe(true);

    // Deterministic non-LLM size rotation trims leading lines into _removed.md
    const rotated = rotateMemoryFileIfNeededSync(deps, {
      scope,
      relPath: 'journal/2026-01.md',
      maxBytes: 400,
      keepBytes: 220,
      now: t0,
    });
    expect(rotated.rotated).toBe(true);
    expect(rotated.trimmedBytes).toBeGreaterThan(0);

    const liveAfterRotate = readMemoryDocument(s.dataDir, scope, 'journal/2026-01.md');
    expect(Buffer.byteLength(liveAfterRotate!.content, 'utf8')).toBeLessThanOrEqual(400);
    expect(liveAfterRotate!.content).toContain('marker_29');

    const trashPath = join(memoryScopeRoot(s.dataDir, scope), MEMORY_REMOVED_FILE);
    expect(existsSync(trashPath)).toBe(true);
    expect(readFileSync(trashPath, 'utf8')).toContain('marker_0');

    // Soft-delete another doc into _removed.md at t0 + 10 days -> removed from live disk and FTS5
    writeMemoryDocumentAtomic(deps, {
      scope,
      relPath: 'memory/runbook.md',
      content: 'UniqueTokenXYZ runbook instructions\n',
      actor: 'owner',
    });
    expect(
      searchMemoryFts(s.db, { teamId: s.team.id, query: 'UniqueTokenXYZ' }).hits.some(
        (h) => h.relPath === 'memory/runbook.md',
      ),
    ).toBe(true);

    softDeleteMemoryDocumentSync(deps, {
      scope,
      relPath: 'memory/runbook.md',
      now: t0 + 10 * 24 * 60 * 60 * 1000,
    });
    expect(readMemoryDocument(s.dataDir, scope, 'memory/runbook.md')).toBeNull();
    expect(searchMemoryFts(s.db, { teamId: s.team.id, query: 'UniqueTokenXYZ' }).hits).toEqual([]);
    expect(readFileSync(trashPath, 'utf8')).toContain('UniqueTokenXYZ');

    // Purge at t0 + 30 days: t0 entry is purged, t0 + 10d entry is kept
    const purged1 = purgeExpiredRemovedMemorySync(deps, {
      scope,
      now: t0 + MEMORY_REMOVED_RETENTION_MS,
    });
    expect(purged1).toBe(1);
    expect(readFileSync(trashPath, 'utf8')).not.toContain('marker_0');
    expect(readFileSync(trashPath, 'utf8')).toContain('UniqueTokenXYZ');

    // Purge at t0 + 40 days: t0 + 10d entry is purged and _removed.md is cleaned up
    const purged2 = purgeExpiredRemovedMemorySync(deps, {
      scope,
      now: t0 + 10 * 24 * 60 * 60 * 1000 + MEMORY_REMOVED_RETENTION_MS,
    });
    expect(purged2).toBe(1);
    expect(readMemoryDocument(s.dataDir, scope, MEMORY_REMOVED_FILE)).toBeNull();
  });
});
