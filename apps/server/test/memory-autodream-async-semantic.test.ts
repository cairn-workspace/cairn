import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  type AutoDreamConsolidationRunner,
  type AutoDreamRunnerContext,
  listAutoDreamSnapshots,
  undoAutoDreamSnapshot,
} from '../src/services/memory/memory-autodream.js';
import { maybeRunAutoDreamAsync } from '../src/services/memory/memory-autodream-async.js';
import { normalizeRelativeDates } from '../src/services/memory/memory-autodream-semantic.js';
import {
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
} from '../src/services/memory/memory-autodream-state.js';
import { memoryScopeRoot } from '../src/services/memory/memory-file-layout.js';
import {
  MEMORY_REMOVED_FILE,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import {
  executeMemoryWriteTool,
  MEMORY_TOPIC_MAX_BYTES,
} from '../src/services/memory/memory-tools-vnext.js';
import { splitOversizedMemoryTopic } from '../src/services/memory/memory-topic-split.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(teamId = 'team-autodream-semantic') {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-autodream-sem-'));
  const opened = openDbWithHandle(':memory:');
  const { db } = opened;
  const baseTime = Date.UTC(2026, 11, 10, 12, 0, 0);
  db.insert(team).values({ id: teamId, name: 'AutoDream Semantic', createdAt: baseTime }).run();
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

function insertSessions(f: ReturnType<typeof fixture>, count: number, startAt: number) {
  for (let i = 0; i < count; i += 1) {
    const createdAt = startAt + i * 1_000;
    f.db
      .insert(session)
      .values({
        id: `sess-sem-${startAt}-${i}`,
        teamId: f.teamId,
        kind: 'worker',
        runtime: 'claude',
        projectId: null,
        status: 'completed',
        epochCursors: {},
        createdAt,
        updatedAt: createdAt + 500,
        closedAt: createdAt + 500,
      })
      .run();
  }
}

describe('AutoDream 4-phase async semantic consolidation (#5989)', () => {
  test('normalizes English and Chinese relative dates to absolute ISO dates idempotently', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const r1 = normalizeRelativeDates('- Deployed hotfix yesterday and verified today', now);
    expect(r1.count).toBe(2);
    expect(r1.line).toContain('2026-12-10');
    expect(r1.line).toContain('2026-12-11');

    const r2 = normalizeRelativeDates('- 昨天上线，今天复验，3 days ago 备份', now);
    expect(r2.count).toBe(3);
    expect(r2.line).toContain('2026-12-10');
    expect(r2.line).toContain('2026-12-11');
    expect(r2.line).toContain('2026-12-08');

    const idempotent = normalizeRelativeDates(r1.line, now);
    expect(idempotent.count).toBe(0);
    expect(idempotent.line).toBe(r1.line);
  });

  test('runs 4 phases with injectable runner, keeps protected lines, prunes MEMORY.md, and undoes snapshot', async () => {
    const f = fixture();
    const runAt = f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000;
    const ownerWrite = writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Team Memory\n- Owner rule: never bypass CI gates\n',
      actor: 'owner',
      protectOwnerRule: true,
    });
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: [
        '# Team Memory',
        '- Owner rule: never bypass CI gates',
        '- Deploy target: staging (updated yesterday)',
        '- Old note referencing `apps/server/src/deleted-file.ts`',
        ...Array.from({ length: 12 }, (_, idx) => `- Index line ${idx}: details`),
        '',
      ].join('\n'),
      expectedBaseVersion: ownerWrite.document.sha256,
      actor: 'coordinator',
    });
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'memory/ops.md',
      content: [
        '# Ops Notes',
        '- Port: 3000',
        '- Port: 8787 (switched yesterday)',
        '- Dead ref `apps/server/src/deleted-file.ts`',
        '',
      ].join('\n'),
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    const capturedContexts: AutoDreamRunnerContext[] = [];
    const runner: AutoDreamConsolidationRunner = async (ctx) => {
      capturedContexts.push(ctx);
      return {
        modelUsed: ctx.model?.model ?? 'claude-sonnet-4-5',
        updates: [
          {
            relPath: 'MEMORY.md',
            content: [
              '# Team Memory',
              '- Deploy target: staging (2026-12-10)',
              ...Array.from({ length: 12 }, (_, idx) => `- Index line ${idx}: details`),
              '',
            ].join('\n'),
            removedLines: ['- Old note referencing `apps/server/src/deleted-file.ts`'],
            normalizedDates: 1,
            deadRefsPruned: 1,
          },
          {
            relPath: 'memory/ops.md',
            content: ['# Ops Notes', '- Port: 8787 (switched 2026-12-10)', ''].join('\n'),
            removedLines: ['- Port: 3000', '- Dead ref `apps/server/src/deleted-file.ts`'],
            normalizedDates: 1,
            conflictsResolved: 1,
            deadRefsPruned: 1,
          },
        ],
      };
    };

    const result = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: runAt,
      maxIndexLines: 6,
      model: { model: 'claude-sonnet-4-5', runtime: 'claude' },
      fileExists: (refPath) => refPath !== 'apps/server/src/deleted-file.ts',
      consolidationRunner: runner,
    });

    expect(result.consolidated).toBe(true);
    expect(result.mode).toBe('semantic');
    expect(result.fallbackUsed).toBe(false);
    expect(result.modelUsed).toBe('claude-sonnet-4-5');
    expect(result.phases.map((p) => p.phase)).toEqual([
      'orientation',
      'gather_signal',
      'consolidation',
      'prune_and_index',
    ]);
    const capturedCtx = capturedContexts[0];
    expect(capturedCtx?.signal.relativeDateHits.length).toBeGreaterThanOrEqual(2);
    expect(capturedCtx?.signal.deadFileRefs.map((d) => d.refPath)).toContain(
      'apps/server/src/deleted-file.ts',
    );
    expect(result.datesNormalized).toBeGreaterThanOrEqual(2);
    expect(result.deadRefsPruned).toBeGreaterThanOrEqual(2);
    expect(result.indexTrimmedLines).toBeGreaterThan(0);
    expect(result.snapshotId).toBeTruthy();

    const memoryDoc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(memoryDoc?.content).toContain('- Owner rule: never bypass CI gates');
    expect(memoryDoc?.content.trim().split('\n').length).toBeLessThanOrEqual(6);

    const opsDoc = readMemoryDocument(f.dataDir, f.scope, 'memory/ops.md');
    expect(opsDoc?.content).toContain('- Port: 8787 (switched 2026-12-10)');
    expect(opsDoc?.content).not.toContain('- Port: 3000');

    const removedDoc = readMemoryDocument(f.dataDir, f.scope, MEMORY_REMOVED_FILE);
    expect(removedDoc?.content).toContain('apps/server/src/deleted-file.ts');

    const snapshots = listAutoDreamSnapshots(f.dataDir, f.scope);
    expect(snapshots).toHaveLength(1);
    const undone = undoAutoDreamSnapshot(f.deps, {
      scope: f.scope,
      snapshotId: result.snapshotId ?? undefined,
    });
    expect(undone.restored).toBe(true);
    expect(undone.filesRestored).toContain('MEMORY.md');
    expect(undone.filesRestored).toContain('memory/ops.md');
    expect(readMemoryDocument(f.dataDir, f.scope, 'memory/ops.md')?.content).toContain(
      '- Port: 3000',
    );
  });

  test('falls back cleanly to deterministic consolidation on runner error', async () => {
    const f = fixture();
    const runAt = f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000;
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'memory/deploy.md',
      content: [
        '# Deploy',
        '- Region: us-west-1',
        '- Region: us-east-1 (updated yesterday)',
        '- Obsolete script `apps/server/src/gone.ts`',
        '',
      ].join('\n'),
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    const result = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: runAt,
      fileExists: (refPath) => refPath !== 'apps/server/src/gone.ts',
      consolidationRunner: async () => {
        throw new Error('upstream LLM rate limited');
      },
    });

    expect(result.consolidated).toBe(true);
    expect(result.mode).toBe('deterministic-fallback');
    expect(result.fallbackUsed).toBe(true);
    expect(result.datesNormalized).toBeGreaterThanOrEqual(1);
    expect(result.contradictionsPruned).toBeGreaterThanOrEqual(1);
    expect(result.deadRefsPruned).toBeGreaterThanOrEqual(1);
    const doc = readMemoryDocument(f.dataDir, f.scope, 'memory/deploy.md');
    expect(doc?.content).not.toContain('us-west-1');
    expect(doc?.content).toContain('2026-12-10');
    expect(doc?.content).not.toContain('apps/server/src/gone.ts');
  });

  test('handles >64KB topic file with structured guidance, auto-split/archive, and undo', async () => {
    const f = fixture();
    const oversized = [
      '# Long Topic',
      ...Array.from(
        { length: 700 },
        (_, i) => `- Entry ${String(i).padStart(4, '0')}: ${'x'.repeat(100)}`,
      ),
      '',
    ].join('\n');
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(MEMORY_TOPIC_MAX_BYTES);

    let thrown: unknown = null;
    try {
      executeMemoryWriteTool(
        { db: f.db, dataDir: f.dataDir, teamId: f.teamId },
        { op: 'create_file', path: 'memory/huge-topic.md', text: oversized, actor: 'coordinator' },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    const httpErr = thrown as HttpError;
    expect(httpErr.reason).toBe('memory_topic_too_large');
    expect(httpErr.fields?.code).toBe('MEMORY_TOPIC_TOO_LARGE');
    expect(httpErr.message).toContain('memory/huge-topic-archive-');

    const split = splitOversizedMemoryTopic(f.deps, {
      scope: f.scope,
      relPath: 'memory/huge-topic.md',
      content: oversized,
      now: Date.UTC(2026, 11, 11, 12, 0, 0),
      actor: 'coordinator',
    });
    expect(split.split).toBe(true);
    expect(split.activeBytes).toBeLessThanOrEqual(MEMORY_TOPIC_MAX_BYTES);
    expect(split.archivePaths.length).toBeGreaterThanOrEqual(1);
    for (const archivePath of split.archivePaths) {
      const archived = readMemoryDocument(f.dataDir, f.scope, archivePath);
      expect(archived).not.toBeNull();
      expect(Buffer.byteLength(archived?.content ?? '', 'utf8')).toBeLessThanOrEqual(
        MEMORY_TOPIC_MAX_BYTES,
      );
    }
    const active = readMemoryDocument(f.dataDir, f.scope, 'memory/huge-topic.md');
    expect(active?.content).toContain(split.archivePaths[0] ?? '');
    expect(active?.content).toContain('Entry 0699');

    const scopeRoot = memoryScopeRoot(f.dataDir, f.scope);
    writeFileSync(join(scopeRoot, 'memory', 'disk-huge.md'), oversized, 'utf8');
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    const dreamed = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000,
    });
    expect(dreamed.consolidated).toBe(true);
    expect(dreamed.oversizedTopicsSplit.length).toBeGreaterThanOrEqual(1);
    expect(
      Buffer.byteLength(
        readMemoryDocument(f.dataDir, f.scope, 'memory/disk-huge.md')?.content ?? '',
        'utf8',
      ),
    ).toBeLessThanOrEqual(MEMORY_TOPIC_MAX_BYTES);

    const undone = undoAutoDreamSnapshot(f.deps, {
      scope: f.scope,
      snapshotId: dreamed.snapshotId ?? undefined,
    });
    expect(undone.restored).toBe(true);
    expect(undone.filesDeleted.length).toBeGreaterThanOrEqual(1);
  });

  test('respects file lock and skips cleanly when locked', async () => {
    const f = fixture();
    const scopeRoot = memoryScopeRoot(f.dataDir, f.scope);
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Team Memory\n- Item yesterday\n',
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);
    writeFileSync(join(scopeRoot, '.autodream.lock'), 'locked', 'utf8');

    const res = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000,
    });
    expect(res.consolidated).toBe(false);
    expect(res.skippedReason).toBe('locked');
  });

  test('populates orientation, oversized topic signal, model forwarding, and re-runs after interval elapses', async () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Team Memory\n- Regular unprotected note that exceeds thirty bytes\n',
      actor: 'coordinator',
    });
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'memory/topic.md',
      content: '# Topic\n- Oversized topic note exceeding thirty bytes\n',
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime);

    let capturedModel: { readonly model?: string; readonly runtime?: string } | undefined;
    let capturedMemLines = -1;
    let capturedProtected: readonly string[] = [];
    let capturedOversized: string[] = [];

    const firstNow = f.baseTime + AUTODREAM_MIN_INTERVAL_MS + 60_000;
    const first = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: firstNow,
      maxTopicBytes: 30,
      model: { model: 'claude-sonnet-4-5' },
      consolidationRunner: async (ctx) => {
        capturedModel = ctx.model;
        const memFile = ctx.orientation.files.find((x) => x.relPath === 'MEMORY.md');
        capturedMemLines = memFile?.lines ?? -1;
        capturedProtected = memFile?.protectedLines ?? [];
        capturedOversized = ctx.signal.oversizedTopics.map((x) => x.relPath);
        return {
          updates: ctx.files.map((x) => ({ relPath: x.relPath, content: x.content })),
          modelUsed: 'claude-sonnet-4-5',
        };
      },
    });
    expect(first.consolidated).toBe(true);
    expect(capturedModel).toEqual({ model: 'claude-sonnet-4-5' });
    expect(capturedMemLines).toBe(2);
    expect(capturedProtected).toEqual([]);
    expect(capturedOversized).toEqual(['memory/topic.md']);

    const tooSoon = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: firstNow + 1_000,
    });
    expect(tooSoon.consolidated).toBe(false);
    expect(tooSoon.skippedReason).toBe('interval_not_elapsed');

    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, firstNow + 5_000);
    const second = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: firstNow + AUTODREAM_MIN_INTERVAL_MS + 60_000,
    });
    expect(second.consolidated).toBe(true);
  });
});
