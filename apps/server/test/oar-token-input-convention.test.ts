import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  session as sessionTable,
  tokenUsage,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import {
  OAR_USAGE_CUTOVER_MS,
  rebaseOarInputToUncached,
} from '../src/services/oar/oar-input-rebase.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { bootServer } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const DAY = Date.parse('2026-12-18T10:00:00+08:00');

function world() {
  const db = openMemoryDb();
  const seeded = seed(db);
  return { db, teamId: seeded.team.id, userId: seeded.user.id };
}

describe('OAR worker usage: input counts the cache, Cairn stores the uncached part', () => {
  test('a Gemini 4 Hydrogen report keeps cacheRead out of input and the day total is not doubled', async () => {
    const { db, teamId } = world();
    const dir = makeTestTempDir('oar-input-convention-');
    dirs.push(dir);
    const store = new OarStreamStore({ db, streamsDir: dir });
    const created = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
    db.update(sessionTable).set({ createdAt: DAY }).where(eq(sessionTable.id, created.id)).run();

    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: DAY,
          kind: 'usage' as const,
          payload: {
            model: 'gemini-pro-orchestrator-neon',
            tokens: { input: 99_657, output: 353, cacheRead: 91_707, cacheWrite: 0 },
          },
        },
        {
          oarSeq: 1,
          at: DAY + 1,
          kind: 'usage' as const,
          payload: {
            model: 'gemini-pro-orchestrator-neon',
            tokens: { input: 150_000, output: 500, cacheRead: 120_000, cacheWrite: 5_000 },
          },
        },
      ],
    });

    const row = db.select().from(tokenUsage).where(eq(tokenUsage.buildId, created.id)).get();
    expect(row).toMatchObject({
      input: 25_000,
      output: 500,
      cacheRead: 120_000,
      cacheWrite: 5_000,
    });
    const [day] = dailyUsage(db, teamId, {
      days: 7,
      tz: 'Asia/Shanghai',
      now: DAY + 3_600_000,
    }).days;
    expect(day?.tasks).toBe(150_500);
  });
});

describe('CodeBuddy request usage', () => {
  test('each request adds its own tokens under the model the runtime announced', async () => {
    const { db, teamId } = world();
    const dir = makeTestTempDir('oar-codebuddy-usage-');
    dirs.push(dir);
    const store = new OarStreamStore({ db, streamsDir: dir });
    const created = await store.createSession({ teamId, kind: 'worker', runtime: 'codebuddy' });
    const request = (oarSeq: number, input: number, output: number, cacheRead: number) => ({
      oarSeq,
      at: DAY + oarSeq,
      kind: 'usage' as const,
      payload: {
        frameType: 'session/update',
        usage: {
          context: { tokens: 25_378, contextWindow: 960_000, percent: 3 },
          input,
          output,
          cacheRead,
          cacheWrite: 0,
        },
      },
    });

    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: DAY,
          kind: 'lifecycle' as const,
          payload: { event: 'model', model: 'hy4flash' },
        },
        request(1, 23_593, 23, 1_024),
        request(2, 89, 36, 24_576),
      ],
    });

    expect(db.select().from(tokenUsage).where(eq(tokenUsage.buildId, created.id)).all()).toEqual([
      expect.objectContaining({
        model: 'hy4flash',
        input: 23_682,
        output: 59,
        cacheRead: 25_600,
        cacheWrite: 0,
      }),
    ]);
  });
});

describe('rebaseOarInputToUncached', () => {
  test('rewrites worker rows and post-cutover Coordinator turns, leaves earlier turns alone', () => {
    const server = bootServer();
    const { db } = server;
    const teamId = server.team.id;
    const userId = server.user.id;
    db.insert(sessionTable)
      .values({
        id: 'worker-1',
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
        epochCursors: {},
        createdAt: DAY,
        updatedAt: DAY,
      })
      .run();
    db.insert(tokenUsage)
      .values({
        buildId: 'worker-1',
        model: 'm',
        input: 1_000,
        output: 50,
        cacheRead: 900,
        cacheWrite: 50,
        costInput: 10,
        costOutput: 5,
        costCacheRead: 1,
        costCacheWrite: 0.5,
        costTotal: 16.5,
      })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-1',
        chiefId: `chief-${teamId}`,
        userId,
        teamId,
        title: 't',
        createdAt: DAY,
        updatedAt: DAY,
        sessionId: 'sess-thread-1',
        sessionOpenedAt: DAY,
      })
      .run();
    db.insert(tokenUsage)
      .values({ buildId: 'thread-1', model: 'm', input: 700, cacheRead: 560, cacheWrite: 40 })
      .run();
    const turn = (stepId: string, firstReportAt: number, input: number, cacheRead: number) =>
      db
        .insert(chiefTurnUsage)
        .values({
          stepId,
          threadId: 'thread-1',
          model: 'm',
          input,
          cacheRead,
          cacheWrite: 0,
          createdAt: firstReportAt,
          firstReportAt,
        })
        .run();
    turn('before', OAR_USAGE_CUTOVER_MS - 1, 100, 560);
    turn('after-1', DAY, 400, 300);
    turn('after-2', DAY + 1, 200, 0);

    rebaseOarInputToUncached(db);

    const worker = db.select().from(tokenUsage).where(eq(tokenUsage.buildId, 'worker-1')).get();
    expect(worker).toMatchObject({ input: 50, costInput: 0.5, costTotal: 7 });
    const thread = db.select().from(tokenUsage).where(eq(tokenUsage.buildId, 'thread-1')).get();
    expect(thread?.input).toBe(700 - 300);
    const turns = db
      .select()
      .from(chiefTurnUsage)
      .where(and(eq(chiefTurnUsage.threadId, 'thread-1')))
      .all()
      .map((t) => [t.stepId, t.input])
      .sort();
    expect(turns).toEqual([
      ['after-1', 100],
      ['after-2', 200],
      ['before', 100],
    ]);
  });
});
