import { join } from 'node:path';
import { createSessionLifecycleSpool, openOarRuntimeSession } from '@cairn/oar-runtime';
import { ensurePrivateDir, writePrivateFile } from '../../machine/private-fs.js';
import { ProcessTree, SESSION_TREE_ENV } from '../../machine/process-tree.js';
import type { OarWorkerLifecycleAdapterOptions, OarWorkerReopenContext } from './worker-adapter.js';
import type {
  OarBufferedRecord,
  OarUnackedSpool,
  WorkerPersistedState,
} from './worker-lifecycle.js';

export interface OarLifecycleStore {
  readonly directory: string;
  readonly persistedStateFor: (sessionId: string) => WorkerPersistedState | undefined;
  readonly persist: (state: WorkerPersistedState) => void;
  readonly unackedBufferFor: (sessionId: string) => OarBufferedRecord[];
  readonly unackedSpoolFor: (sessionId: string) => OarUnackedSpool;
}

const LEGACY_SPOOL_SUFFIX = '.unacked.json';
const SPOOL_SUFFIX = '.unacked.jsonl';
export const DEFAULT_IDLE_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

export function resolveIdleSessionTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.CAIRN_IDLE_SESSION_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_IDLE_SESSION_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_SESSION_TIMEOUT_MS;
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

export function createOarLifecycleStore(homeDir: string): OarLifecycleStore {
  const spool = createSessionLifecycleSpool<WorkerPersistedState, OarBufferedRecord>({
    directory: join(homeDir, 'oar', 'lifecycle'),
    filePrefix: 'worker-',
    spoolSuffix: SPOOL_SUFFIX,
    legacySpoolSuffix: LEGACY_SPOOL_SUFFIX,
    logTag: 'lifecycle-store',
    isState: isPersistedState,
    isRecord: isBufferedRecord,
    ensurePrivateDir,
    writePrivateFile,
  });

  return {
    directory: spool.directory,
    persistedStateFor(sessionId) {
      const state = spool.loadState(sessionId);
      return state?.sessionId === sessionId ? state : undefined;
    },
    persist(state) {
      spool.saveState(state.sessionId, state);
    },
    unackedBufferFor: spool.readSpool,
    unackedSpoolFor(sessionId) {
      return {
        append(records) {
          spool.appendSpool(sessionId, records);
        },
        trim(remaining) {
          spool.trimSpool(sessionId, remaining);
        },
        discard() {
          spool.discardSpool(sessionId);
        },
      };
    },
  };
}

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
      if (!options?.hasSessionTreeMarker?.(nativeSessionId)) return;
      const tree = new ProcessTree(null, { env: SESSION_TREE_ENV, value: nativeSessionId }, 500);
      await tree.kill();
    },
  };
}
