import { DAILY_USAGE_MAX_DAYS, type OutsideUsageRow } from '@cairn/shared';

export const OUTSIDE_USAGE_FIRST_DELAY_MS = 2 * 60_000;
export const OUTSIDE_USAGE_INTERVAL_MS = 30 * 60_000;

export interface OutsideUsageReportsOptions {
  readonly scan: (since: number, signal: AbortSignal) => Promise<OutsideUsageRow[]>;
  readonly report: (rows: OutsideUsageRow[], signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

function midnightDaysAgo(days: number): number {
  const at = new Date();
  at.setHours(0, 0, 0, 0);
  at.setDate(at.getDate() - days);
  return at.getTime();
}

export function startOutsideUsageReports(options: OutsideUsageReportsOptions): void {
  let backlog: OutsideUsageRow[] | null = null;
  let historySent = false;
  let lastSent = '';
  const pass = async (): Promise<void> => {
    try {
      if (!historySent) {
        backlog ??= await options.scan(midnightDaysAgo(DAILY_USAGE_MAX_DAYS - 1), options.signal);
        await options.report(backlog, options.signal);
        backlog = null;
        historySent = true;
      }
      const rows = await options.scan(midnightDaysAgo(1), options.signal);
      const state = JSON.stringify(rows);
      if (state !== lastSent) await options.report(rows, options.signal);
      lastSent = state;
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
