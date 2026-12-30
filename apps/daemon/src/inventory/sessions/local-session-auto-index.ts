import { homedir } from 'node:os';
import { join } from 'node:path';
import { LocalSessionIndex } from './local-session-index.js';

const DEFAULT_INITIAL_DELAY_MS = 5_000;
const DEFAULT_ACTIVE_INTERVAL_MS = 30_000;
const DEFAULT_BUSY_INTERVAL_MS = 2_000;
const DEFAULT_MAX_IDLE_INTERVAL_MS = 5 * 60_000;
const DEFAULT_FILE_BATCH = 60;
const DEFAULT_AGY_DB_BATCH = 40;

interface LocalSessionAutoIndexOptions {
  readonly cairnHome: string;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly userHome?: string;
  readonly enabled?: boolean;
  readonly initialDelayMs?: number;
  readonly activeIntervalMs?: number;
  readonly maxIdleIntervalMs?: number;
  readonly fileBatchSize?: number;
  readonly antigravityDbBatchSize?: number;
}

function isEnabledFlag(value: string | undefined): boolean {
  if (value === undefined) return true;
  const normalized = value.trim().toLowerCase();
  return normalized !== 'off' && normalized !== '0' && normalized !== 'false';
}

export function nextLocalSessionIdleMs(currentMs: number, maxIdleMs: number): number {
  const base = Math.max(1_000, currentMs);
  return Math.min(maxIdleMs, Math.round(base * 2));
}

/**
 * Starts incremental local session indexing automatically when the runner connects
 * to a server. Writes the same index database queried by `cairn session-search`,
 * runs in bounded batches, backs off while idle, and stops on runner shutdown.
 */
export function startLocalSessionAutoIndex(options: LocalSessionAutoIndexOptions): void {
  const enabled = options.enabled ?? isEnabledFlag(process.env.CAIRN_LOCAL_SESSION_INDEX);
  if (!enabled || options.signal.aborted) return;

  const index = new LocalSessionIndex({
    dbPath: join(options.cairnHome, 'local-sessions-index.sqlite'),
    userHome: options.userHome ?? homedir(),
    enabled: true,
    cairnDirs: [options.cairnHome],
    maxFileUpdatesPerScan: options.fileBatchSize ?? DEFAULT_FILE_BATCH,
    maxAntigravityDbsPerScan: options.antigravityDbBatchSize ?? DEFAULT_AGY_DB_BATCH,
    prioritizeDirtyCandidates: true,
  });

  const activeMs = options.activeIntervalMs ?? DEFAULT_ACTIVE_INTERVAL_MS;
  const busyMs = Math.max(250, Math.min(DEFAULT_BUSY_INTERVAL_MS, activeMs));
  const maxIdleMs = Math.max(activeMs, options.maxIdleIntervalMs ?? DEFAULT_MAX_IDLE_INTERVAL_MS);
  let idleMs = activeMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let closed = false;
  let running = false;

  const closeOnce = () => {
    if (closed) return;
    closed = true;
    try {
      index.close();
    } catch {
      // Best-effort close on shutdown.
    }
  };

  const schedule = (delayMs: number) => {
    if (stopped || options.signal.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    timer.unref?.();
  };

  const tick = async (): Promise<void> => {
    if (stopped || options.signal.aborted || running) return;
    running = true;
    try {
      await index.scan();
      if (stopped || options.signal.aborted) return;
      if (index.pendingBacklog()) {
        idleMs = activeMs;
        schedule(busyMs);
        return;
      }
      const delay = idleMs;
      idleMs = nextLocalSessionIdleMs(idleMs, maxIdleMs);
      schedule(delay);
    } catch (err) {
      options.log(
        `local session auto-index scan failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!stopped && !options.signal.aborted) schedule(activeMs);
    } finally {
      running = false;
      if (stopped) closeOnce();
    }
  };

  const onAbort = () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!running) closeOnce();
  };

  options.signal.addEventListener('abort', onAbort, { once: true });
  schedule(options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
}
