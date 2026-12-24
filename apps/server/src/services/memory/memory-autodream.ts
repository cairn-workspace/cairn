import { WORKSPACE_MARKERS } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  createAutoDreamBackgroundTick,
  maybeRunAutoDreamForTeamAsync,
} from './memory-autodream-async.js';
import { consolidateDocumentContent } from './memory-autodream-consolidate.js';
import {
  type AutoDreamConsolidationRunner,
  type AutoDreamFileSnapshot,
  type AutoDreamModelHint,
  type AutoDreamOrientation,
  type AutoDreamPhaseTrace,
  type AutoDreamRunnerContext,
  type AutoDreamRunnerOutput,
  type AutoDreamSemanticUpdate,
  type AutoDreamSignal,
  type AutoDreamSnapshotRecord,
  type AutoDreamUndoResult,
  type AutoDreamZombieReminder,
  listAutoDreamSnapshots,
  type MemoryZombieReference,
  undoAutoDreamSnapshot,
} from './memory-autodream-semantic.js';
import {
  AUTODREAM_BACKGROUND_TICK_MS,
  AUTODREAM_MAX_INDEX_BYTES,
  AUTODREAM_MAX_INDEX_LINES,
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
  type AutoDreamAsyncOptions,
  type AutoDreamAsyncResult,
  type AutoDreamResolvedRunner,
  type AutoDreamResult,
  type AutoDreamSkippedReason,
  type AutoDreamState,
  queryNewSessions,
  readAutoDreamState,
  resolveTeamMemoryScopes,
  tryWithAutoDreamLock,
  writeAutoDreamState,
} from './memory-autodream-state.js';
import {
  listMemoryScope,
  type MemoryScope,
  memoryScopeRoot,
  protectedMemoryLineHashes,
} from './memory-file-layout.js';
import {
  appendMemoryRemovedEntries,
  type MemoryFileDeps,
  purgeExpiredRemovedMemorySync,
  writeMemoryDocumentAtomic,
} from './memory-files.js';

export {
  AUTODREAM_BACKGROUND_TICK_MS,
  AUTODREAM_MAX_INDEX_BYTES,
  AUTODREAM_MAX_INDEX_LINES,
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
  type AutoDreamAsyncOptions,
  type AutoDreamAsyncResult,
  type AutoDreamConsolidationRunner,
  type AutoDreamFileSnapshot,
  type AutoDreamModelHint,
  type AutoDreamOrientation,
  type AutoDreamPhaseTrace,
  type AutoDreamResolvedRunner,
  type AutoDreamResult,
  type AutoDreamRunnerContext,
  type AutoDreamRunnerOutput,
  type AutoDreamSemanticUpdate,
  type AutoDreamSignal,
  type AutoDreamSkippedReason,
  type AutoDreamSnapshotRecord,
  type AutoDreamState,
  type AutoDreamUndoResult,
  type AutoDreamZombieReminder,
  createAutoDreamBackgroundTick,
  listAutoDreamSnapshots,
  type MemoryZombieReference,
  maybeRunAutoDreamForTeamAsync,
  undoAutoDreamSnapshot,
};

export function maybeRunAutoDream(
  deps: MemoryFileDeps,
  options: {
    scope: MemoryScope;
    now?: number;
    minIntervalMs?: number;
    minNewSessions?: number;
    maxIndexLines?: number;
    maxIndexBytes?: number;
  },
): AutoDreamResult {
  const now = options.now ?? nowMs();
  const minIntervalMs = options.minIntervalMs ?? AUTODREAM_MIN_INTERVAL_MS;
  const minNewSessions = options.minNewSessions ?? AUTODREAM_MIN_NEW_SESSIONS;
  const maxIndexLines = options.maxIndexLines ?? AUTODREAM_MAX_INDEX_LINES;
  const maxIndexBytes = options.maxIndexBytes ?? AUTODREAM_MAX_INDEX_BYTES;
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);

  const locked = tryWithAutoDreamLock(scopeRoot, () => {
    const state = readAutoDreamState(scopeRoot);
    if (state.lastConsolidatedAt > 0 && now - state.lastConsolidatedAt < minIntervalMs) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'interval_not_elapsed' as const,
        newSessionCount: 0,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const sessions = queryNewSessions(deps.db, options.scope, state.lastSessionCreatedAt);
    if (sessions.count < minNewSessions) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'insufficient_sessions' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const referenceTime =
      state.lastConsolidatedAt > 0 ? state.lastConsolidatedAt : (sessions.earliestAt ?? now);
    if (now - referenceTime < minIntervalMs) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'interval_not_elapsed' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const files = listMemoryScope(deps.dataDir, options.scope).filter(
      (file) =>
        file.relPath === WORKSPACE_MARKERS.memoryIndex || file.relPath.startsWith('memory/'),
    );
    if (files.length === 0) {
      writeAutoDreamState(scopeRoot, {
        version: 1,
        lastConsolidatedAt: now,
        lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
        totalRuns: state.totalRuns + 1,
      });
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'no_memory_files' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    let duplicatesMerged = 0;
    let contradictionsPruned = 0;
    let stalePruned = 0;
    let indexTrimmedLines = 0;
    let conflictsSkipped = 0;
    const filesTouched: string[] = [];

    for (const file of files) {
      const protectedHashes = protectedMemoryLineHashes(scopeRoot, file.relPath);
      const consolidated = consolidateDocumentContent(
        file,
        protectedHashes,
        now,
        maxIndexLines,
        maxIndexBytes,
      );
      if (consolidated.content === file.content) continue;
      try {
        writeMemoryDocumentAtomic(deps, {
          scope: options.scope,
          relPath: file.relPath,
          content: consolidated.content,
          expectedBaseVersion: file.sha256,
          actor: 'coordinator',
        });
        if (consolidated.prunedLines.length > 0) {
          appendMemoryRemovedEntries(
            deps,
            options.scope,
            file.relPath,
            consolidated.prunedLines.join('\n'),
            now,
          );
        }
        duplicatesMerged += consolidated.duplicatesMerged;
        contradictionsPruned += consolidated.contradictionsPruned;
        stalePruned += consolidated.stalePruned;
        indexTrimmedLines += consolidated.indexTrimmedLines;
        filesTouched.push(file.relPath);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          conflictsSkipped += 1;
          continue;
        }
        throw error;
      }
    }

    purgeExpiredRemovedMemorySync(deps, { scope: options.scope, now });
    writeAutoDreamState(scopeRoot, {
      version: 1,
      lastConsolidatedAt: now,
      lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
      totalRuns: state.totalRuns + 1,
    });

    return {
      scope: options.scope,
      consolidated: true,
      newSessionCount: sessions.count,
      duplicatesMerged,
      contradictionsPruned,
      stalePruned,
      indexTrimmedLines,
      filesTouched,
      conflictsSkipped,
    };
  });

  if (!locked.acquired) {
    return {
      scope: options.scope,
      consolidated: false,
      skippedReason: 'locked',
      newSessionCount: 0,
      duplicatesMerged: 0,
      contradictionsPruned: 0,
      stalePruned: 0,
      indexTrimmedLines: 0,
      filesTouched: [],
      conflictsSkipped: 0,
    };
  }
  return locked.value;
}

export function maybeRunAutoDreamForTeam(options: {
  db: Db;
  dataDir: string;
  teamId: string;
  now?: number;
  minIntervalMs?: number;
  minNewSessions?: number;
}): AutoDreamResult[] {
  const targets = resolveTeamMemoryScopes(options.dataDir, options.teamId);
  return targets.map((scope) =>
    maybeRunAutoDream(
      { db: options.db, dataDir: options.dataDir },
      {
        scope,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
        ...(options.minNewSessions !== undefined ? { minNewSessions: options.minNewSessions } : {}),
      },
    ),
  );
}
