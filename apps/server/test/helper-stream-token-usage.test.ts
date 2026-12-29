import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  provider as providerTable,
  session as sessionTable,
  tokenUsage,
} from '../src/db/schema.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const PRICED_MODEL = 'anthropic-ultra/claude-sonnet-5-5';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function seedPricedProvider(s: TestServer): void {
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-helper-usage',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'anthropic-ultra',
      label: 'Anthropic Ultra',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'anthropic-messages',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', cost: RATES }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
}

describe('issue #8184: OarStreamStore folds helper token usage on live append and cold reload', () => {
  test('persists helper token usage with cost and avoids double-counting after cold cache reload', () => {
    const server = bootServer();
    seedPricedProvider(server);

    const dataDir = mkdtempSync(join(tmpdir(), 'helper-usage-'));
    disposables.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const streamsDir = join(dataDir, 'streams');
    const store = new OarStreamStore({ db: server.db, streamsDir });

    const now = Date.now();
    server.db
      .insert(sessionTable)
      .values({
        id: 'helper-usage-1',
        teamId: server.team.id,
        kind: 'helper',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 0,
        epochCursors: {},
        checkpointEveryRecords: 50,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    store.append({
      sessionId: 'helper-usage-1',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'usage',
          payload: {
            scope: 'turn-1',
            model: PRICED_MODEL,
            tokens: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 50 },
          },
        },
      ],
    });

    const firstRow = server.db
      .select()
      .from(tokenUsage)
      .where(eq(tokenUsage.buildId, 'helper-usage-1'))
      .get();
    expect(firstRow).toBeDefined();
    expect(firstRow?.input).toBe(850);
    expect(firstRow?.output).toBe(200);
    expect(firstRow?.cacheRead).toBe(100);
    expect(firstRow?.cacheWrite).toBe(50);
    expect(firstRow?.costTotal).toBeGreaterThan(0);

    const reloadedStore = new OarStreamStore({ db: server.db, streamsDir });
    reloadedStore.append({
      sessionId: 'helper-usage-1',
      runEpoch: 1,
      records: [
        {
          oarSeq: 1,
          at: now + 1000,
          kind: 'usage',
          payload: {
            scope: 'turn-1',
            model: PRICED_MODEL,
            tokens: { input: 1500, output: 300, cacheRead: 100, cacheWrite: 50 },
          },
        },
      ],
    });

    const afterReload = server.db
      .select()
      .from(tokenUsage)
      .where(eq(tokenUsage.buildId, 'helper-usage-1'))
      .get();
    expect(afterReload?.input).toBe(1350);
    expect(afterReload?.output).toBe(300);

    server.db
      .insert(sessionTable)
      .values({
        id: 'coord-usage-1',
        teamId: server.team.id,
        kind: 'coordinator',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 0,
        epochCursors: {},
        checkpointEveryRecords: 50,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    store.append({
      sessionId: 'coord-usage-1',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now + 2000,
          kind: 'usage',
          payload: {
            scope: 'turn-1',
            model: PRICED_MODEL,
            tokens: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ],
    });

    const coordRow = server.db
      .select()
      .from(tokenUsage)
      .where(eq(tokenUsage.buildId, 'coord-usage-1'))
      .get();
    expect(coordRow).toBeUndefined();
  });
});
