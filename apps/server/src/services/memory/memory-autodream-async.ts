import { WORKSPACE_MARKERS } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  consolidateDocumentContent,
  consolidateDocumentSemanticDeterministic,
  emptySkippedAsyncResult,
  isStructuralLine,
  lineHash,
} from './memory-autodream-consolidate.js';
import {
  type AutoDreamFileSnapshot,
  type AutoDreamOrientation,
  type AutoDreamPhaseTrace,
  type AutoDreamRunnerContext,
  type AutoDreamSignal,
  type AutoDreamZombieReminder,
  createDefaultFileChecker,
  createDefaultZombieChecker,
  extractFileReferences,
  formatIsoDateUtc,
  normalizeRelativeDates,
  preserveProtectedLines,
  recordAutoDreamSnapshot,
} from './memory-autodream-semantic.js';
import {
  AUTODREAM_MAX_INDEX_BYTES,
  AUTODREAM_MAX_INDEX_LINES,
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
  type AutoDreamAsyncOptions,
  type AutoDreamAsyncResult,
  type AutoDreamResolvedRunner,
  queryNewSessionsDetailed,
  readAutoDreamState,
  resolveTeamMemoryScopes,
  tryWithAutoDreamLockAsync,
  writeAutoDreamState,
} from './memory-autodream-state.js';
import {
  listMemoryScope,
  type MemoryScope,
  memoryScopeRoot,
  protectedMemoryLineHashes,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  appendMemoryRemovedEntries,
  type MemoryFileDeps,
  purgeExpiredRemovedMemorySync,
  writeMemoryDocumentAtomic,
} from './memory-files.js';
import { MEMORY_TOPIC_MAX_BYTES, splitOversizedMemoryTopic } from './memory-topic-split.js';

export async function maybeRunAutoDreamAsync(
  deps: MemoryFileDeps,
  options: AutoDreamAsyncOptions,
): Promise<AutoDreamAsyncResult> {
  const now = options.now ?? nowMs();
  const minIntervalMs = options.minIntervalMs ?? AUTODREAM_MIN_INTERVAL_MS;
  const minNewSessions = options.minNewSessions ?? AUTODREAM_MIN_NEW_SESSIONS;
  const maxIndexLines = options.maxIndexLines ?? AUTODREAM_MAX_INDEX_LINES;
  const maxIndexBytes = options.maxIndexBytes ?? AUTODREAM_MAX_INDEX_BYTES;
  const maxTopicBytes = options.maxTopicBytes ?? MEMORY_TOPIC_MAX_BYTES;
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);

  const locked = await tryWithAutoDreamLockAsync(scopeRoot, async () => {
    const state = readAutoDreamState(scopeRoot);
    if (state.lastConsolidatedAt > 0 && now - state.lastConsolidatedAt < minIntervalMs) {
      return emptySkippedAsyncResult(options.scope, 'interval_not_elapsed', 0);
    }

    const sessions = queryNewSessionsDetailed(deps.db, options.scope, state.lastSessionCreatedAt);
    if (sessions.count < minNewSessions) {
      return emptySkippedAsyncResult(options.scope, 'insufficient_sessions', sessions.count);
    }

    const referenceTime =
      state.lastConsolidatedAt > 0 ? state.lastConsolidatedAt : (sessions.earliestAt ?? now);
    if (now - referenceTime < minIntervalMs) {
      return emptySkippedAsyncResult(options.scope, 'interval_not_elapsed', sessions.count);
    }

    const phases: AutoDreamPhaseTrace[] = [];

    const p1Start = Date.now();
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
      return emptySkippedAsyncResult(options.scope, 'no_memory_files', sessions.count);
    }

    const protectedByPath = new Map<string, { hashes: ReadonlySet<string>; lines: string[] }>();
    const orientationFiles = files.map((file) => {
      const hashes = protectedMemoryLineHashes(scopeRoot, file.relPath);
      const rawLines = splitMemoryLines(file.content);
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const protectedLines = rawLines.filter(
        (line) => !isStructuralLine(line) && hashes.has(lineHash(line)),
      );
      protectedByPath.set(file.relPath, { hashes, lines: protectedLines });
      return {
        relPath: file.relPath,
        bytes: Buffer.byteLength(file.content, 'utf8'),
        lines: rawLines.length,
        sha256: file.sha256,
        protectedLines,
      };
    });
    const referenceDateIso = formatIsoDateUtc(now);
    const orientation: AutoDreamOrientation = {
      scope: options.scope,
      now,
      referenceDateIso,
      files: orientationFiles,
    };
    phases.push({
      phase: 'orientation',
      durationMs: Date.now() - p1Start,
      summary: `inspected ${files.length} memory file(s)`,
    });

    const p2Start = Date.now();
    const fileExists = createDefaultFileChecker(files, options.workspaceRoot, options.fileExists);
    const zombieExists = createDefaultZombieChecker(files, {
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options.fileExists !== undefined ? { fileExists: options.fileExists } : {}),
      ...(options.symbolExists !== undefined ? { symbolExists: options.symbolExists } : {}),
      ...(options.flagExists !== undefined ? { flagExists: options.flagExists } : {}),
    });
    const relativeDateHits: Array<{ relPath: string; line: string }> = [];
    const deadFileRefs: Array<{ relPath: string; refPath: string; line: string }> = [];
    const oversizedTopics: Array<{ relPath: string; bytes: number }> = [];

    for (const file of files) {
      const bytes = Buffer.byteLength(file.content, 'utf8');
      if (file.relPath !== WORKSPACE_MARKERS.memoryIndex && bytes > maxTopicBytes) {
        oversizedTopics.push({ relPath: file.relPath, bytes });
      }
      const rawLines = splitMemoryLines(file.content);
      for (const line of rawLines) {
        if (isStructuralLine(line)) continue;
        if (normalizeRelativeDates(line, now).count > 0) {
          relativeDateHits.push({ relPath: file.relPath, line });
        }
        if (fileExists !== null) {
          for (const refPath of extractFileReferences(line)) {
            if (!fileExists(refPath)) {
              deadFileRefs.push({ relPath: file.relPath, refPath, line });
            }
          }
        }
      }
    }
    const signal: AutoDreamSignal = {
      newSessionCount: sessions.count,
      recentSessionIds: sessions.recentIds,
      relativeDateHits,
      deadFileRefs,
      oversizedTopics,
    };
    phases.push({
      phase: 'gather_signal',
      durationMs: Date.now() - p2Start,
      summary: `${sessions.count} sessions, ${relativeDateHits.length} relative date(s), ${deadFileRefs.length} dead ref(s), ${oversizedTopics.length} oversized topic(s)`,
    });

    const p3Start = Date.now();
    let mode: AutoDreamAsyncResult['mode'] = 'deterministic';
    let modelUsed: string | undefined;
    let fallbackUsed = false;
    let fallbackReason: string | undefined;
    const candidateByPath = new Map<
      string,
      {
        content: string;
        prunedLines: string[];
        duplicatesMerged: number;
        contradictionsPruned: number;
        stalePruned: number;
        datesNormalized: number;
        deadRefsPruned: number;
      }
    >();

    if (options.consolidationRunner !== undefined) {
      const runnerCtx: AutoDreamRunnerContext = {
        scope: options.scope,
        now,
        referenceDateIso,
        ...(options.model !== undefined ? { model: options.model } : {}),
        orientation,
        signal,
        files: files.map((f) => ({
          relPath: f.relPath,
          content: f.content,
          sha256: f.sha256,
          protectedLines: protectedByPath.get(f.relPath)?.lines ?? [],
        })),
        maxIndexLines,
        maxIndexBytes,
        maxTopicBytes,
      };
      try {
        const output = await options.consolidationRunner(runnerCtx);
        if (output !== null && typeof output === 'object' && Array.isArray(output.updates)) {
          mode = 'semantic';
          modelUsed = output.modelUsed ?? options.model?.model;
          const byPath = new Map(files.map((f) => [f.relPath, f]));
          for (const update of output.updates) {
            const orig = byPath.get(update.relPath);
            if (orig === undefined || typeof update.content !== 'string') continue;
            const protectedInfo = protectedByPath.get(orig.relPath);
            const guardedContent = preserveProtectedLines(
              update.content,
              protectedInfo?.lines ?? [],
            );
            candidateByPath.set(orig.relPath, {
              content: guardedContent,
              prunedLines: [...(update.removedLines ?? [])],
              duplicatesMerged: 0,
              contradictionsPruned: update.conflictsResolved ?? 0,
              stalePruned: 0,
              datesNormalized: update.normalizedDates ?? 0,
              deadRefsPruned: update.deadRefsPruned ?? 0,
            });
          }
        } else {
          fallbackUsed = true;
          mode = 'deterministic-fallback';
          fallbackReason = 'invalid_runner_output';
        }
      } catch (error) {
        fallbackUsed = true;
        mode = 'deterministic-fallback';
        fallbackReason = error instanceof Error ? error.name : 'runner_error';
      }
    }

    const zombieReminders: AutoDreamZombieReminder[] = [];
    if (mode !== 'semantic') {
      for (const file of files) {
        const protectedHashes = protectedByPath.get(file.relPath)?.hashes ?? new Set<string>();
        const det = consolidateDocumentSemanticDeterministic(
          file,
          protectedHashes,
          now,
          maxIndexLines,
          maxIndexBytes,
          zombieExists,
        );
        zombieReminders.push(...det.zombieReminders);
        candidateByPath.set(file.relPath, {
          content: det.content,
          prunedLines: det.prunedLines,
          duplicatesMerged: det.duplicatesMerged,
          contradictionsPruned: det.contradictionsPruned,
          stalePruned: det.stalePruned,
          datesNormalized: det.datesNormalized,
          deadRefsPruned: det.deadRefsPruned,
        });
      }
    }
    phases.push({
      phase: 'consolidation',
      durationMs: Date.now() - p3Start,
      summary: `mode=${mode}, candidates=${candidateByPath.size}`,
    });

    const p4Start = Date.now();
    let duplicatesMerged = 0;
    let contradictionsPruned = 0;
    let stalePruned = 0;
    let indexTrimmedLines = 0;
    let datesNormalized = 0;
    let deadRefsPruned = 0;
    let conflictsSkipped = 0;
    const filesTouched: string[] = [];
    const oversizedTopicsSplit: string[] = [];
    const snapshotFiles: AutoDreamFileSnapshot[] = [];

    for (const file of files) {
      const candidate = candidateByPath.get(file.relPath);
      const protectedHashes = protectedByPath.get(file.relPath)?.hashes ?? new Set<string>();
      const workingContent = candidate?.content ?? file.content;
      const postConsolidated = consolidateDocumentContent(
        { ...file, content: workingContent },
        protectedHashes,
        now,
        maxIndexLines,
        maxIndexBytes,
      );
      const finalContent = postConsolidated.content;
      const combinedPruned = [...(candidate?.prunedLines ?? []), ...postConsolidated.prunedLines];

      if (
        file.relPath !== WORKSPACE_MARKERS.memoryIndex &&
        Buffer.byteLength(finalContent, 'utf8') > maxTopicBytes
      ) {
        try {
          const splitResult = splitOversizedMemoryTopic(deps, {
            scope: options.scope,
            relPath: file.relPath,
            content: finalContent,
            maxBytes: maxTopicBytes,
            now,
            actor: 'coordinator',
            expectedBaseVersion: file.sha256,
          });
          if (splitResult.split) {
            oversizedTopicsSplit.push(file.relPath);
            filesTouched.push(file.relPath, ...splitResult.archivePaths);
            snapshotFiles.push({
              relPath: file.relPath,
              beforeSha256: file.sha256,
              afterSha256: splitResult.activeVersion,
            });
            for (const arch of splitResult.archiveVersions) {
              snapshotFiles.push({
                relPath: arch.relPath,
                beforeSha256: null,
                afterSha256: arch.sha256,
              });
            }
          }
          if (combinedPruned.length > 0) {
            appendMemoryRemovedEntries(
              deps,
              options.scope,
              file.relPath,
              combinedPruned.join('\n'),
              now,
            );
          }
          duplicatesMerged +=
            (candidate?.duplicatesMerged ?? 0) + postConsolidated.duplicatesMerged;
          contradictionsPruned +=
            (candidate?.contradictionsPruned ?? 0) + postConsolidated.contradictionsPruned;
          stalePruned += (candidate?.stalePruned ?? 0) + postConsolidated.stalePruned;
          datesNormalized += candidate?.datesNormalized ?? 0;
          deadRefsPruned += candidate?.deadRefsPruned ?? 0;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflictsSkipped += 1;
            continue;
          }
          throw error;
        }
        continue;
      }

      if (finalContent === file.content) continue;
      try {
        const written = writeMemoryDocumentAtomic(deps, {
          scope: options.scope,
          relPath: file.relPath,
          content: finalContent,
          expectedBaseVersion: file.sha256,
          actor: 'coordinator',
        });
        if (combinedPruned.length > 0) {
          appendMemoryRemovedEntries(
            deps,
            options.scope,
            file.relPath,
            combinedPruned.join('\n'),
            now,
          );
        }
        snapshotFiles.push({
          relPath: file.relPath,
          beforeSha256: file.sha256,
          afterSha256: written.document.sha256,
        });
        duplicatesMerged += (candidate?.duplicatesMerged ?? 0) + postConsolidated.duplicatesMerged;
        contradictionsPruned +=
          (candidate?.contradictionsPruned ?? 0) + postConsolidated.contradictionsPruned;
        stalePruned += (candidate?.stalePruned ?? 0) + postConsolidated.stalePruned;
        indexTrimmedLines += postConsolidated.indexTrimmedLines;
        datesNormalized += candidate?.datesNormalized ?? 0;
        deadRefsPruned += candidate?.deadRefsPruned ?? 0;
        filesTouched.push(file.relPath);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          conflictsSkipped += 1;
          continue;
        }
        throw error;
      }
    }

    const snapshotRecord =
      snapshotFiles.length > 0
        ? recordAutoDreamSnapshot(scopeRoot, {
            createdAt: now,
            mode,
            ...(modelUsed !== undefined ? { modelUsed } : {}),
            files: snapshotFiles,
          })
        : null;

    purgeExpiredRemovedMemorySync(deps, { scope: options.scope, now });
    writeAutoDreamState(scopeRoot, {
      version: 1,
      lastConsolidatedAt: now,
      lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
      totalRuns: state.totalRuns + 1,
    });
    phases.push({
      phase: 'prune_and_index',
      durationMs: Date.now() - p4Start,
      summary: `touched=${filesTouched.length}, trimmed=${indexTrimmedLines}, split=${oversizedTopicsSplit.length}`,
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
      mode,
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      fallbackUsed,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
      datesNormalized,
      deadRefsPruned,
      zombieReminders,
      oversizedTopicsSplit,
      snapshotId: snapshotRecord?.id ?? null,
      phases,
    };
  });

  if (!locked.acquired) {
    return emptySkippedAsyncResult(options.scope, 'locked', 0);
  }
  return locked.value;
}

export async function maybeRunAutoDreamForTeamAsync(options: {
  readonly db: Db;
  readonly dataDir: string;
  readonly teamId: string;
  readonly now?: number;
  readonly minIntervalMs?: number;
  readonly minNewSessions?: number;
  readonly resolveRunner?: (scope: MemoryScope) => AutoDreamResolvedRunner | null;
  readonly workspaceRootForScope?: (scope: MemoryScope) => string | undefined;
  readonly fileExists?: (refPath: string) => boolean;
}): Promise<AutoDreamAsyncResult[]> {
  const targets = resolveTeamMemoryScopes(options.dataDir, options.teamId);
  const results: AutoDreamAsyncResult[] = [];
  for (const scope of targets) {
    let resolved: AutoDreamResolvedRunner | null = null;
    if (options.resolveRunner !== undefined) {
      try {
        resolved = options.resolveRunner(scope);
      } catch {
        resolved = null;
      }
    }
    const workspaceRoot = options.workspaceRootForScope?.(scope);
    results.push(
      await maybeRunAutoDreamAsync(
        { db: options.db, dataDir: options.dataDir },
        {
          scope,
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
          ...(options.minNewSessions !== undefined
            ? { minNewSessions: options.minNewSessions }
            : {}),
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          ...(options.fileExists !== undefined ? { fileExists: options.fileExists } : {}),
          ...(resolved?.model !== undefined ? { model: resolved.model } : {}),
          ...(resolved?.consolidationRunner !== undefined
            ? { consolidationRunner: resolved.consolidationRunner }
            : {}),
        },
      ),
    );
  }
  return results;
}

export function createAutoDreamBackgroundTick(
  run: () => Promise<unknown>,
  onError: (error: unknown) => void,
): () => Promise<boolean> {
  let inFlight = false;
  return async () => {
    if (inFlight) return false;
    inFlight = true;
    try {
      await run();
      return true;
    } catch (error: unknown) {
      onError(error);
      return true;
    } finally {
      inFlight = false;
    }
  };
}
