import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from '../../private-fs.js';
import { ProcessTree, SESSION_TREE_ENV } from '../../process-tree.js';
import type { OarWorkerLifecycleAdapterOptions, OarWorkerReopenContext } from './worker-adapter.js';
import type { OarBufferedRecord, WorkerPersistedState } from './worker-lifecycle.js';

/** File-backed, per-session worker lifecycle snapshots beneath the runner's private home. */
export interface OarLifecycleStore {
  readonly directory: string;
  readonly persistedStateFor: (sessionId: string) => WorkerPersistedState | undefined;
  readonly persist: (state: WorkerPersistedState) => void;
  readonly unackedBufferFor: (sessionId: string) => OarBufferedRecord[];
  readonly persistUnacked: (sessionId: string, records: readonly OarBufferedRecord[]) => void;
}

function snapshotPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}.json`);
}

function spoolPath(directory: string, sessionId: string): string {
  return join(directory, `worker-${encodeURIComponent(sessionId)}.unacked.json`);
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
      ensurePrivateDir(directory);
      writePrivateFile(snapshotPath(directory, state.sessionId), JSON.stringify(state));
    },
    unackedBufferFor(sessionId) {
      const path = spoolPath(directory, sessionId);
      if (!existsSync(path)) return [];
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isBufferedRecord);
      } catch {
        return [];
      }
    },
    persistUnacked(sessionId, records) {
      ensurePrivateDir(directory);
      // Trim-on-ack: an empty buffer removes the pending set by writing an empty spool.
      writePrivateFile(spoolPath(directory, sessionId), JSON.stringify(records));
    },
  };
}

/**
 * The production lifecycle adapter: per-session durability, native-session reopen through the
 * already-probed OAR client, and a documented cleanup hook (OAR's `Session.dispose()` owns
 * native process teardown; a crash mid-dispose is recovered from the `cleanupPending` phase
 * plus `reopenSession` on re-entry).
 */
export function productionOarLifecycleOptions(homeDir: string): OarWorkerLifecycleAdapterOptions {
  const store = createOarLifecycleStore(homeDir);
  return {
    persist: store.persist,
    stateForSession: store.persistedStateFor,
    unackedBufferFor: store.unackedBufferFor,
    persistUnacked: (sessionId, records) => store.persistUnacked(sessionId, records),
    reopenSession: (nativeSessionId: string, context: OarWorkerReopenContext) =>
      context.client.openSession(context.installation, {
        ...context.sessionOptions,
        resume: nativeSessionId,
      }),
    cleanupDescendants: async (nativeSessionId: string) => {
      // Kill descendants carrying this session marker. Use a dummy root pid so we don't
      // signal our own process group; marker scan finds the real holders.
      const tree = new ProcessTree(
        2_147_483_647,
        { env: SESSION_TREE_ENV, value: nativeSessionId },
        500,
      );
      await tree.kill();
    },
  };
}
