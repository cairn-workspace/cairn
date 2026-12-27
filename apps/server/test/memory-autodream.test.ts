import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type HarnessRuntime, OAR_HARNESS_CATALOG } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team } from '../src/db/schema.js';
import { maybeRunAutoDreamForTeamAsync } from '../src/services/memory/memory-autodream.js';
import { maybeRunAutoDreamAsync } from '../src/services/memory/memory-autodream-async.js';
import {
  AUTODREAM_MAX_INDEX_BYTES,
  AUTODREAM_MAX_INDEX_LINES,
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
} from '../src/services/memory/memory-autodream-state.js';
import {
  MEMORY_REMOVED_FILE,
  memoryVersions,
  readMemoryDocument,
  restoreMemorySnapshot,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const ALL_HARNESSES = Object.keys(OAR_HARNESS_CATALOG) as HarnessRuntime[];

function fixture(teamId = 'team-autodream') {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-autodream-'));
  const opened = openDbWithHandle(':memory:');
  const { db } = opened;
  const baseTime = Date.UTC(2026, 11, 1, 0, 0, 0);
  db.insert(team)
    .values({
      id: teamId,
      name: 'AutoDream Test',
      createdAt: baseTime,
    })
    .run();
  cleanups.push(() => {
    opened.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    db,
    dataDir,
    teamId,
    baseTime,
    deps: { db, dataDir },
    scope: { teamId, projectId: null as string | null },
  };
}

function insertSessions(
  f: ReturnType<typeof fixture>,
  count: number,
  startAt: number,
  options: { projectId?: string | null; runtimes?: readonly HarnessRuntime[] } = {},
) {
  const runtimes = options.runtimes ?? ALL_HARNESSES;
  for (let i = 0; i < count; i += 1) {
    const createdAt = startAt + i * 1_000;
    const runtime = runtimes[i % runtimes.length] ?? 'claude';
    f.db
      .insert(session)
      .values({
        id: `sess-${startAt}-${i}`,
        teamId: f.teamId,
        kind: 'worker',
        runtime,
        projectId: options.projectId ?? null,
        status: 'completed',
        epochCursors: {},
        createdAt,
        updatedAt: createdAt + 500,
        closedAt: createdAt + 500,
      })
      .run();
  }
}

describe('autoDream background memory consolidation', () => {
  test('enforces dual gate (>= 24h elapsed AND >= 5 new sessions) with injectable clock', async () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Team Memory\n- Duplicate item\n- duplicate item.\n',
      actor: 'coordinator',
    });

    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS - 1, f.baseTime);
    const tooFewSessions = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 1_000,
    });
    expect(tooFewSessions.consolidated).toBe(false);
    expect(tooFewSessions.skippedReason).toBe('insufficient_sessions');

    insertSessions(f, 1, f.baseTime + 10_000);
    const tooSoon = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS - 60_000,
    });
    expect(tooSoon.consolidated).toBe(false);
    expect(tooSoon.skippedReason).toBe('interval_not_elapsed');

    const consolidatedAt = f.baseTime + AUTODREAM_MIN_INTERVAL_MS;
    const ran = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: consolidatedAt,
    });
    expect(ran.consolidated).toBe(true);
    expect(ran.newSessionCount).toBe(AUTODREAM_MIN_NEW_SESSIONS);
    expect(ran.duplicatesMerged).toBeGreaterThanOrEqual(1);

    const immediateRetry = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: consolidatedAt + 1_000,
    });
    expect(immediateRetry.consolidated).toBe(false);
    expect(immediateRetry.skippedReason).toBe('interval_not_elapsed');
  });

  test('merges duplicates, prunes contradicted and stale entries, respects owner protection, bounds MEMORY.md to <=200 lines / <=25KB, and retains full memoryVersions history', async () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '- Owner invariant: never disable TLS verification\n',
      actor: 'owner',
    });
    const afterOwner = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(afterOwner).not.toBeNull();

    const bloatedLines: string[] = [
      '# Team Memory',
      '- Owner invariant: never disable TLS verification',
    ];
    for (let i = 0; i < 230; i += 1) {
      bloatedLines.push(`- Historical log entry #${i}: ${'x'.repeat(80)}`);
    }
    bloatedLines.push(
      '- Deploy target: staging',
      '- Deploy target: production',
      '- Always run pnpm test before push',
      '- always run pnpm test before push.',
      '- Legacy endpoint [deprecated]',
      '- Temporary promo flag (expires: 2025-01-01)',
      '- Active reminder (expires: 2028-01-01)',
    );
    const beforeDoc = writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: `${bloatedLines.join('\n')}\n`,
      expectedBaseVersion: afterOwner?.sha256,
      actor: 'coordinator',
    }).document;

    insertSessions(f, 5, f.baseTime);
    const result = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 5_000,
    });

    expect(result.consolidated).toBe(true);
    expect(result.duplicatesMerged).toBeGreaterThanOrEqual(1);
    expect(result.contradictionsPruned).toBeGreaterThanOrEqual(1);
    expect(result.stalePruned).toBeGreaterThanOrEqual(2);

    const afterDoc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(afterDoc).not.toBeNull();
    const lines = afterDoc?.content.trimEnd().split('\n') ?? [];
    expect(lines.length).toBeLessThanOrEqual(AUTODREAM_MAX_INDEX_LINES);
    expect(Buffer.byteLength(afterDoc?.content ?? '', 'utf8')).toBeLessThanOrEqual(
      AUTODREAM_MAX_INDEX_BYTES,
    );

    expect(afterDoc?.content).toContain('- Owner invariant: never disable TLS verification');
    expect(afterDoc?.content).toContain('- Deploy target: production');
    expect(afterDoc?.content).not.toContain('- Deploy target: staging');
    expect(afterDoc?.content).not.toContain('[deprecated]');
    expect(afterDoc?.content).not.toContain('(expires: 2025-01-01)');
    expect(afterDoc?.content).toContain('- Active reminder (expires: 2028-01-01)');

    const trash = readMemoryDocument(f.dataDir, f.scope, MEMORY_REMOVED_FILE);
    expect(trash?.content).toContain('- Deploy target: staging');

    const versions = memoryVersions(f.deps, f.scope, 'MEMORY.md');
    expect(versions.some((v) => v.sha256 === beforeDoc.sha256)).toBe(true);

    const restored = restoreMemorySnapshot(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      sha256: beforeDoc.sha256,
      baseVersion: afterDoc?.sha256 ?? '',
      actor: 'owner',
    });
    expect(restored.document.sha256).toBe(beforeDoc.sha256);
  });

  test('counts sessions uniformly across all 24 OAR harnesses without vendor whitelists', async () => {
    const f = fixture('team-all-harnesses');
    expect(ALL_HARNESSES.length).toBeGreaterThanOrEqual(24);
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '- Repeat note\n- repeat note\n',
      actor: 'coordinator',
    });

    insertSessions(f, ALL_HARNESSES.length, f.baseTime, { runtimes: ALL_HARNESSES });
    const results = await maybeRunAutoDreamForTeamAsync({
      db: f.db,
      dataDir: f.dataDir,
      teamId: f.teamId,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS,
    });
    expect(results.length).toBeGreaterThanOrEqual(1);
    const teamResult = results.find((entry) => entry.scope.projectId === null);
    expect(teamResult?.consolidated).toBe(true);
    expect(teamResult?.newSessionCount).toBe(ALL_HARNESSES.length);
  });

  test('preserves active Chinese supersession rules while pruning genuinely stale entries (#7023)', async () => {
    const f = fixture('team-active-supersession');
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: [
        '# Team Memory',
        '- 桌面自动化统一采用 cua-driver，已废弃旧方案 agent-desktop。',
        '- [deprecated] use agent-desktop',
        '- ~~legacy desktop runner~~',
        '- 老端口 8080 不再使用',
      ].join('\n'),
      actor: 'coordinator',
    });

    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);
    const result = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS,
    });
    expect(result.consolidated).toBe(true);
    expect(result.stalePruned).toBe(3);

    const afterDoc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(afterDoc?.content).toContain(
      '- 桌面自动化统一采用 cua-driver，已废弃旧方案 agent-desktop。',
    );
    expect(afterDoc?.content).not.toContain('[deprecated] use agent-desktop');
    expect(afterDoc?.content).not.toContain('legacy desktop runner');
    expect(afterDoc?.content).not.toContain('老端口 8080 不再使用');
  });
});
