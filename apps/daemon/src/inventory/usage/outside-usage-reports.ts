import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DAILY_USAGE_MAX_DAYS, type OutsideUsageRow } from '@cairn/shared';

export const OUTSIDE_USAGE_FIRST_DELAY_MS = 2 * 60_000;
export const OUTSIDE_USAGE_INTERVAL_MS = 30 * 60_000;

export interface OutsideUsageReportsOptions {
  readonly scan: (since: number, signal: AbortSignal) => Promise<OutsideUsageRow[]>;
  readonly report: (rows: OutsideUsageRow[], signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  /** Daemon-private file remembering when the last report reached the server. */
  readonly statePath?: string;
}

function midnightDaysAgo(days: number): number {
  const at = new Date();
  at.setHours(0, 0, 0, 0);
  at.setDate(at.getDate() - days);
  return at.getTime();
}

function startOfDay(at: number): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function readLastReportedAt(path: string | undefined): number | undefined {
  if (path === undefined) return undefined;
  try {
    const value = (JSON.parse(readFileSync(path, 'utf8')) as { lastReportedAt?: unknown })
      .lastReportedAt;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeLastReportedAt(path: string | undefined, at: number): void {
  if (path === undefined) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify({ lastReportedAt: at }));
    renameSync(temp, path);
  } catch {
    void 0;
  }
}

export function startOutsideUsageReports(options: OutsideUsageReportsOptions): void {
  let backlog: OutsideUsageRow[] | null = null;
  let historySent = false;
  let lastReportedAt = readLastReportedAt(options.statePath);
  let lastSent = '';
  const pass = async (): Promise<void> => {
    try {
      if (!historySent) {
        backlog ??= await options.scan(midnightDaysAgo(DAILY_USAGE_MAX_DAYS - 1), options.signal);
        await options.report(backlog, options.signal);
        backlog = null;
        historySent = true;
      }
      // Start from the last day a report reached the server (or yesterday when
      // unknown), so days missed while the daemon was offline are backfilled.
      const since =
        lastReportedAt === undefined
          ? midnightDaysAgo(1)
          : Math.min(midnightDaysAgo(1), startOfDay(lastReportedAt));
      const rows = await options.scan(since, options.signal);
      const state = JSON.stringify(rows);
      if (state !== lastSent) await options.report(rows, options.signal);
      lastSent = state;
      lastReportedAt = Date.now();
      writeLastReportedAt(options.statePath, lastReportedAt);
    } catch (error) {
      if (options.signal.aborted) return;
      options.log(
        `outside usage report failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    schedule(OUTSIDE_USAGE_INTERVAL_MS);
  };
  const schedule = (delay: number): void => {
    if (options.signal.aborted) return;
    const timer = setTimeout(() => {
      options.signal.removeEventListener('abort', cancel);
      void pass();
    }, delay);
    const cancel = () => clearTimeout(timer);
    options.signal.addEventListener('abort', cancel, { once: true });
    timer.unref();
  };
  schedule(OUTSIDE_USAGE_FIRST_DELAY_MS);
}
