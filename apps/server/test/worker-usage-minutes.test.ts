import { afterEach, describe, expect, it } from 'vitest';
import {
  recordWorkerUsageMinute,
  WORKER_USAGE_RETENTION_MS,
} from '../src/accounts/providers/worker-usage-minutes.js';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team, workerUsageMinute } from '../src/db/schema.js';

describe('recordWorkerUsageMinute', () => {
  const handles: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const h of handles.splice(0)) h.close();
  });

  function makeDb() {
    const handle = openDbWithHandle(':memory:');
    handles.push(handle);
    const { db } = handle;
    db.insert(team).values({ id: 't1', name: 'Test Team', createdAt: 1 }).run();
    for (const id of ['s1', 's2']) {
      db.insert(session)
        .values({
          id,
          teamId: 't1',
          kind: 'worker',
          runtime: 'claude',
          epochCursors: {},
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }
    return db;
  }

  it('ignores empty accountId and timestamps older than retention window while accepting exact boundary', () => {
    const db = makeDb();
    const now = 1_800_000_000_000;
    const oldest = now - WORKER_USAGE_RETENTION_MS;

    expect(WORKER_USAGE_RETENTION_MS).toBe(24 * 60 * 60_000);

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: '',
      at: now,
      tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4 },
      now,
    });

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      at: oldest - 1,
      tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4 },
      now,
    });

    expect(db.select().from(workerUsageMinute).all()).toEqual([]);

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      at: oldest,
      tokens: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 },
      now,
    });

    const rows = db.select().from(workerUsageMinute).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      minuteAt: Math.floor(oldest / 60_000) * 60_000,
      input: 5,
      output: 6,
      cacheRead: 7,
      cacheWrite: 8,
    });
  });

  it('floors timestamps to minute buckets, accumulates conflicts, and prunes expired minutes', () => {
    const db = makeDb();
    const baseMinute = 1_800_000_000_000;

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      at: baseMinute + 12_345,
      tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
      now: baseMinute + 30_000,
    });

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      at: baseMinute + 59_999,
      tokens: { input: 40, output: 25, cacheRead: 8, cacheWrite: 2 },
      now: baseMinute + 59_999,
    });

    recordWorkerUsageMinute(db, {
      sessionId: 's1',
      model: 'claude-sonnet',
      accountId: 'acc-1',
      at: baseMinute + 60_000,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      now: baseMinute + 60_000,
    });

    const beforePrune = db
      .select()
      .from(workerUsageMinute)
      .all()
      .sort((a, b) => a.minuteAt - b.minuteAt);
    expect(beforePrune).toHaveLength(2);
    expect(beforePrune[0]).toMatchObject({
      minuteAt: baseMinute,
      input: 140,
      output: 75,
      cacheRead: 18,
      cacheWrite: 7,
    });
    expect(beforePrune[1]).toMatchObject({
      minuteAt: baseMinute + 60_000,
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
    });

    const pruneNow = baseMinute + WORKER_USAGE_RETENTION_MS + 60_000;
    recordWorkerUsageMinute(db, {
      sessionId: 's2',
      model: 'claude-haiku',
      accountId: 'acc-2',
      at: pruneNow,
      tokens: { input: 9, output: 8, cacheRead: 7, cacheWrite: 6 },
      now: pruneNow,
    });

    const afterPrune = db
      .select()
      .from(workerUsageMinute)
      .all()
      .sort((a, b) => a.minuteAt - b.minuteAt);
    expect(afterPrune.map((r) => r.minuteAt)).toEqual([baseMinute + 60_000, pruneNow]);
  });
});
