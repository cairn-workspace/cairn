import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OutsideUsageRow } from '@cairn/shared';
import { afterEach, expect, test, vi } from 'vitest';
import {
  OUTSIDE_USAGE_FIRST_DELAY_MS,
  OUTSIDE_USAGE_INTERVAL_MS,
  startOutsideUsageReports,
} from '../src/inventory/usage/outside-usage-reports.js';

const AT = new Date(2026, 11, 19, 12).getTime();
afterEach(() => {
  vi.useRealTimers();
});

test('the full history is sent once and kept for the next try when the server is unreachable', async () => {
  vi.useFakeTimers({ now: AT });
  const stop = new AbortController();
  const row = { tool: 'claude', date: '2026-12-19' } as OutsideUsageRow;
  const scans: number[] = [];
  const sent: number[] = [];
  let up = false;
  startOutsideUsageReports({
    scan: async (since) => {
      scans.push(Math.round((AT - since) / 86_400_000));
      return [row];
    },
    report: async (rows) => {
      if (!up) throw new Error('offline');
      sent.push(rows.length);
    },
    signal: stop.signal,
    log: () => {},
  });
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_FIRST_DELAY_MS);
  expect([scans, sent]).toEqual([[371], []]);
  up = true;
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS);
  expect([scans, sent]).toEqual([
    [371, 2],
    [1, 1],
  ]);
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS);
  expect([scans, sent]).toEqual([
    [371, 2, 2],
    [1, 1],
  ]);
  stop.abort();
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS * 3);
  expect(scans).toHaveLength(3);
});

test('days missed while the daemon was offline are scanned again after a restart', async () => {
  vi.useFakeTimers({ now: AT });
  const dir = mkdtempSync(join(tmpdir(), 'outside-usage-reports-'));
  const statePath = join(dir, 'outside-usage-report.json');
  try {
    const first = new AbortController();
    startOutsideUsageReports({
      scan: async () => [],
      report: async () => {},
      signal: first.signal,
      log: () => {},
      statePath,
    });
    await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_FIRST_DELAY_MS + OUTSIDE_USAGE_INTERVAL_MS);
    first.abort();

    vi.setSystemTime(AT + 2 * 86_400_000);
    const scans: number[] = [];
    const second = new AbortController();
    startOutsideUsageReports({
      scan: async (since) => {
        scans.push(Math.round((AT + 2 * 86_400_000 - since) / 86_400_000));
        return [];
      },
      report: async () => {},
      signal: second.signal,
      log: () => {},
      statePath,
    });
    await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_FIRST_DELAY_MS + OUTSIDE_USAGE_INTERVAL_MS);
    second.abort();
    expect(scans).toEqual([371, 3, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
