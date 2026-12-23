import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schedule } from '../src/db/schema.js';
import { ATTACHMENT_GC_INTERVAL_MS } from '../src/services/conversations/attachment-gc.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  applyMisfireCoalescing,
  createScheduleRunner,
  MISFIRE_COALESCE_WINDOW_MS,
} from '../src/services/schedules/scheduler-fire.js';
import { createTickRunner } from '../src/services/schedules/scheduler-tick.js';
import { bootServer, postProject, req, seedTaskModel, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const tempDirs: string[] = [];

function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('scheduler-tick and split module exports', () => {
  test('preserves scheduler exports and wires createScheduleRunner', () => {
    const s = boot();
    expect(typeof createScheduler).toBe('function');
    expect(typeof applyMisfireCoalescing).toBe('function');
    expect(MISFIRE_COALESCE_WINDOW_MS).toBe(12 * 60 * 60_000);
    const runner = createScheduleRunner(s.svc);
    expect(typeof runner.runSchedule).toBe('function');
  });

  test('dispatches due schedules through runSchedule on tick', async () => {
    const s = boot();
    seedTaskModel(s);
    const projectId = await postProject(s.app, 'Tick Dispatch');
    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Tick target',
      spec: 'Run on tick',
    });
    const todoBody = (await todoRes.json()) as { id: string };
    const now = Date.now();
    const schedRes = await req(s.app, 'POST', '/api/schedules', {
      todoId: todoBody.id,
      kind: 'cron',
      cron: '*/5 * * * *',
      tz: 'UTC',
      prompt: 'Ping from tick',
    });
    expect(schedRes.status).toBe(201);
    const created = (await schedRes.json()) as { id: string };
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 1_000 })
      .where(eq(schedule.id, created.id))
      .run();
    const seenIds: string[] = [];
    const tickRunner = createTickRunner(s.svc, { tickMs: 1_000 }, null, async (row) => {
      seenIds.push(row.id);
    });
    await tickRunner.tick(now);
    expect(seenIds).toEqual([created.id]);
    tickRunner.stopGc();
  });

  test('runs attachment GC on interval and allows stopGc cleanly', async () => {
    const s = boot();
    const attachmentsDir = mkdtempSync(join(tmpdir(), 'cairn-sched-tick-gc-'));
    tempDirs.push(attachmentsDir);
    const info = vi.fn();
    const debug = vi.fn();
    const tickRunner = createTickRunner(
      s.svc,
      { tickMs: 1_000 },
      { attachmentsDir, logger: { info, debug } },
      async () => {},
    );
    const start = ATTACHMENT_GC_INTERVAL_MS * 2;
    await tickRunner.runTick(start);
    await tickRunner.runTick(start + 1_000);
    tickRunner.stopGc();
    expect(info).not.toHaveBeenCalledWith(
      expect.anything(),
      'attachment gc failed (scheduler continues)',
    );
  });

  test('tick catches synchronous errors from runTick without rejecting', async () => {
    const s = boot();
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const brokenDeps = {
        ...s.svc,
        get db(): never {
          throw new Error('simulated db error');
        },
      };
      const tickRunner = createTickRunner(brokenDeps, { tickMs: 1_000 }, null, async () => {});
      await expect(tickRunner.tick(Date.now())).resolves.toBeUndefined();
      expect(stderrWrite).toHaveBeenCalledWith(
        expect.stringContaining('Scheduler tick failed: simulated db error'),
      );
    } finally {
      stderrWrite.mockRestore();
    }
  });
});
