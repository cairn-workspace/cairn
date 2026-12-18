import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrialIncomplete } from './classify.js';
import {
  type CodeTaskSettleTarget,
  settleCodeTaskWorkersAndCoordinator,
  WORKER_SILENCE_LIMIT_MS,
} from './code-task.js';
import { lastStreamActivity, runTeardownSteps } from './harness.js';

const target = (overrides: Partial<CodeTaskSettleTarget>): CodeTaskSettleTarget => ({
  idle: async () => {},
  workers: () => [{ id: 'w1', status: 'running' }],
  hasPendingCoordinatorInput: () => false,
  hasInflightWorkerFollowup: () => false,
  workerSilentMs: () => 0,
  report: () => {},
  ...overrides,
});

describe('a code-task trial never goes silent', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('ends a trial whose worker stopped producing output, naming the worker and the silence', async () => {
    const reports: string[] = [];
    const settled = settleCodeTaskWorkersAndCoordinator(
      target({
        workerSilentMs: () => WORKER_SILENCE_LIMIT_MS + 1_000,
        report: (line) => reports.push(line),
      }),
      Date.now() + 2_000,
      5,
    );
    await expect(settled).rejects.toBeInstanceOf(TrialIncomplete);
    await expect(settled).rejects.toThrow(/worker w1 running.*last output \d+s ago/);
  });

  it('ends a trial whose worker is still running at the wall cap instead of grading it', async () => {
    await expect(
      settleCodeTaskWorkersAndCoordinator(target({}), Date.now() + 50, 5),
    ).rejects.toThrow(/wall cap passed while worker w1 running/);
  });

  it('prints the worker status and a waiting line while it settles', async () => {
    const reports: string[] = [];
    await expect(
      settleCodeTaskWorkersAndCoordinator(
        target({ report: (line) => reports.push(line) }),
        Date.now() + 50,
        5,
      ),
    ).rejects.toBeInstanceOf(TrialIncomplete);
    expect(reports[0]).toMatch(/^worker w1 running, last output 0s ago$/);
    expect(reports.some((line) => line.startsWith('waiting: worker w1'))).toBe(true);
  });

  it('does not count its own session_stalled note as the worker being alive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'silent-trial-'));
    dirs.push(dir);
    const file = join(dir, 'w1.jsonl');
    writeFileSync(file, `${JSON.stringify({ at: 1_000, kind: 'thinking' })}\n`);
    appendFileSync(
      file,
      `${JSON.stringify({ at: 9_000, kind: 'lifecycle', payload: { event: 'session_stalled' } })}\n`,
    );
    expect(lastStreamActivity(dir, 'w1')).toEqual({ at: 1_000, kind: 'thinking' });
    expect(lastStreamActivity(dir, 'missing')).toBeNull();
  });

  it('abandons a teardown step that hangs and says which one', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const ran: string[] = [];
    const errors = await runTeardownSteps(
      [
        ['runner dispose', () => new Promise<never>(() => {})],
        ['server dispose', () => ran.push('server dispose')],
      ],
      20,
    );
    expect(errors).toEqual([]);
    expect(ran).toEqual(['server dispose']);
    expect(lines.join('')).toMatch(/teardown: runner dispose still running after 20 ms, abandoned/);
  });
});
