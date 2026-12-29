import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openOarRuntimeSession } from '@cairn/oar-runtime';
import { ensurePrivateDir, writePrivateFile } from '../../private-fs.js';
import { ProcessTree, SESSION_TREE_ENV } from '../../process-tree.js';
import type { OarWorkerLifecycleAdapterOptions, OarWorkerReopenContext } from './worker-adapter.js';
import type {
  OarBufferedRecord,
  OarUnackedSpool,
  WorkerPersistedState,
} from './worker-lifecycle.js';

/** File-backed, per-session worker lifecycle snapshots beneath the runner's private home. */
export interface OarLifecycleStore {
  readonly directory: string;
  readonly persistedStateFor: (sessionId: string) => WorkerPersistedState | undefined;
  readonly persist: (state: WorkerPersistedState) => void;
  readonly unackedBufferFor: (sessionId: string) => OarBufferedRecord[];
  readonly unackedSpoolFor: (sessionId: string) => OarUnackedSpool;
}

const LEGACY_SPOOL_SUFFIX = '.unacked.json';
const SPOOL_SUFFIX = '.unacked.jsonl';
export const ORPHAN_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const COMPACT_SLACK_LINES = 64;
export const DEFAULT_IDLE_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

export function resolveIdleSessionTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.CAIRN_IDLE_SESSION_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_IDLE_SESSION_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_SESSION_TIMEOUT_MS;
}

function snapshotPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}.json`);
}

function spoolPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}${SPOOL_SUFFIX}`);
}

function legacySpoolPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}${LEGACY_SPOOL_SUFFIX}`);
}

function sweepOrphanSpools(directory: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(LEGACY_SPOOL_SUFFIX) && !name.endsWith(SPOOL_SUFFIX)) continue;
    const path = join(directory, name);
    try {
      if (now - statSync(path).mtimeMs > ORPHAN_SPOOL_MAX_AGE_MS) rmSync(path, { force: true });
    } catch (err) {
      console.warn('[lifecycle-store] failed to clean orphan spool file', {
        path,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function encodeLines(records: readonly OarBufferedRecord[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

function isPersistedState(value: unknown): value is WorkerPersistedState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.sessionId === 'string' &&
    typeof state.nativeSessionId === 'string' &&
    Number.isInteger(state.runEpoch) &&
    Number.isInteger(state.lastAckedGlobalSeq) &&
    Number.isInteger(state.nextOarSeq) &&
    (state.phase === undefined ||
      state.phase === 'active' ||
      state.phase === 'warm_idle' ||
      state.phase === 'disposed')
  );
}

function isBufferedRecord(value: unknown): value is OarBufferedRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    Number.isInteger(r.runEpoch) &&
    Number.isInteger(r.globalSeq) &&
    Number.isInteger(r.oarSeq) &&
    typeof r.at === 'number' &&
    typeof r.kind === 'string'
  );
}

/**
 * Create the durable store a restarted runner reads before re-entering a worker. Snapshots are
 * written atomically with 0600 permissions inside a 0700 directory; a truncated or malformed
 * file is treated as a missing snapshot so a cold epoch-1 run can still proceed.
 */
export function createOarLifecycleStore(homeDir: string): OarLifecycleStore {
  const directory = join(homeDir, 'oar', 'lifecycle');
  sweepOrphanSpools(directory, Date.now());
  const spoolLines = new Map<string, number>();
  const spoolPresent = new Set<string>();
  const legacyRemoved = new Set<string>();
  let directoryReady = false;
  const ensureDirOnce = (): void => {
    if (directoryReady) return;
    ensurePrivateDir(directory);
    directoryReady = true;
  };
  const readSpool = (sessionId: string): OarBufferedRecord[] => {
    const path = spoolPath(directory, sessionId);
    const legacy = legacySpoolPath(directory, sessionId);
    try {
      if (existsSync(path)) {
        const raw = readFileSync(path, 'utf8');
        const records: OarBufferedRecord[] = [];
        let nonEmptyLines = 0;
        let corruptedLines = 0;
        for (const line of raw.split('\n')) {
          if (line === '') continue;
          nonEmptyLines += 1;
          try {
            const parsed: unknown = JSON.parse(line);
            if (isBufferedRecord(parsed)) records.push(parsed);
          } catch {
            corruptedLines += 1;
          }
        }
        if (corruptedLines > 0) {
          console.warn(
            `[cairn-daemon] lifecycle-store: skipped ${corruptedLines} corrupted spool line(s) for session ${sessionId}`,
          );
        }
        if (raw.length === 0 || raw.endsWith('\n')) {
          spoolLines.set(sessionId, nonEmptyLines);
        } else {
          spoolLines.delete(sessionId);
        }
        return records;
      }
      if (existsSync(legacy)) {
        const parsed: unknown = JSON.parse(readFileSync(legacy, 'utf8'));
        return Array.isArray(parsed) ? parsed.filter(isBufferedRecord) : [];
      }
    } catch (error) {
      console.warn(
        `[cairn-daemon] lifecycle-store: failed to read spool for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return [];
  };
  const removeSpool = (sessionId: string): void => {
    if (spoolPresent.has(sessionId) || existsSync(spoolPath(directory, sessionId))) {
      rmSync(spoolPath(directory, sessionId), { force: true });
      spoolPresent.delete(sessionId);
    }
    if (!legacyRemoved.has(sessionId)) {
      rmSync(legacySpoolPath(directory, sessionId), { force: true });
      legacyRemoved.add(sessionId);
    }
  };
  const rewriteSpool = (sessionId: string, records: readonly OarBufferedRecord[]): void => {
    ensureDirOnce();
    writePrivateFile(spoolPath(directory, sessionId), encodeLines(records));
    spoolPresent.add(sessionId);
    if (!legacyRemoved.has(sessionId)) {
      rmSync(legacySpoolPath(directory, sessionId), { force: true });
      legacyRemoved.add(sessionId);
    }
    spoolLines.set(sessionId, records.length);
  };
  return {
    directory,
    persistedStateFor(sessionId) {
      const path = snapshotPath(directory, sessionId);
      if (!existsSync(path)) return undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isPersistedState(parsed) || parsed.sessionId !== sessionId) return undefined;
        return parsed;
      } catch {
        return undefined;
      }
    },
    persist(state) {
      ensureDirOnce();
      writePrivateFile(snapshotPath(directory, state.sessionId), JSON.stringify(state));
    },
    unackedBufferFor: readSpool,
    unackedSpoolFor(sessionId) {
      return {
        append(records) {
          if (records.length === 0) return;
          ensureDirOnce();
          if (!spoolLines.has(sessionId)) {
            const existing = readSpool(sessionId);
            if (!spoolLines.has(sessionId)) {
              return rewriteSpool(sessionId, [...existing, ...records]);
            }
          }
          appendFileSync(spoolPath(directory, sessionId), encodeLines(records), { mode: 0o600 });
          spoolPresent.add(sessionId);
          spoolLines.set(sessionId, (spoolLines.get(sessionId) ?? 0) + records.length);
        },
        trim(remaining) {
          if (remaining.length === 0) {
            if (
              spoolLines.get(sessionId) === 0 &&
              !spoolPresent.has(sessionId) &&
              legacyRemoved.has(sessionId)
            ) {
              return;
            }
            removeSpool(sessionId);
            spoolLines.set(sessionId, 0);
            return;
          }
          const lines = spoolLines.get(sessionId);
          if (lines === undefined || lines > remaining.length * 2 + COMPACT_SLACK_LINES) {
            rewriteSpool(sessionId, remaining);
          }
        },
        discard() {
          removeSpool(sessionId);
          spoolLines.delete(sessionId);
        },
      };
    },
  };
}

/**
 * The production lifecycle adapter: per-session durability, native-session reopen through the
 * already-probed OAR client, and a documented cleanup hook (OAR's `Session.dispose()` owns
 * native process teardown; a crash mid-dispose is recovered from the `cleanupPending` phase
 * plus `reopenSession` on re-entry).
 */
export function productionOarLifecycleOptions(
  homeDir: string,
  options?: {
    readonly keepaliveTtlMs?: number;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly hasSessionTreeMarker?: (nativeSessionId: string) => boolean;
  },
): OarWorkerLifecycleAdapterOptions {
  const store = createOarLifecycleStore(homeDir);
  return {
    keepaliveTtlMs: options?.keepaliveTtlMs ?? resolveIdleSessionTimeoutMs(options?.env),
    persist: store.persist,
    stateForSession: store.persistedStateFor,
    unackedBufferFor: store.unackedBufferFor,
    unackedSpoolFor: store.unackedSpoolFor,
    reopenSession: (nativeSessionId: string, context: OarWorkerReopenContext) =>
      openOarRuntimeSession(
        context.client,
        context.installation,
        {
          ...context.sessionOptions,
          resume: nativeSessionId,
        },
        (parts) => {
          context.onLifecycleDrop?.(parts);
        },
        {
          ...(context.allowRefusedDisallowedTools !== undefined
            ? { allowRefusedDisallowedTools: context.allowRefusedDisallowedTools }
            : {}),
          ...(context.retry !== undefined ? { retry: context.retry } : {}),
        },
      ),
    cleanupDescendants: async (nativeSessionId: string) => {
      // OAR's Session.dispose() already owns native process-group teardown. Only run
      // the full environment-marker ProcessTree scan when a caller actually injected
      // CAIRN_SESSION_TREE for this session; otherwise skip the pointless ps -E / /proc scan.
      if (!options?.hasSessionTreeMarker?.(nativeSessionId)) return;
      const tree = new ProcessTree(null, { env: SESSION_TREE_ENV, value: nativeSessionId }, 500);
      await tree.kill();
    },
  };
}
