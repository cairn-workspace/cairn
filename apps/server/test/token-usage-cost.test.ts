import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  provider as providerTable,
  todo as todoTable,
  tokenUsage,
} from '../src/db/schema.js';
import {
  backfillTokenUsageCost,
  ratesForModel,
  upsertTokenUsageWithCost,
} from '../src/services/providers/token-usage-cost.js';
import { bootServer, postProject, type TestServer } from './helpers.js';

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const FREE_RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TOKENS = { input: 1000, output: 2000, cacheRead: 4000, cacheWrite: 8000 };
const PRICED_MODEL = 'stub-gw/org/stub-model';
const FREE_MODEL = 'stub-gw/free-model';
const UNKNOWN_MODEL = 'stub-gw/org/unknown-model';

async function world() {
  const s = bootServer();
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-cost',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [
        { id: 'org/stub-model', name: 'Stub', cost: RATES },
        { id: 'free-model', name: 'Free', cost: FREE_RATES },
      ],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const projectId = await postProject(s.app);
  return { s, projectId };
}

function seedTodo(s: TestServer, projectId: string, title: string): string {
  const id = `todo-${title.replace(/\s+/g, '-').toLowerCase()}-${Date.now()}`;
  s.db
    .insert(todoTable)
    .values({
      id,
      teamId: s.team.id,
      projectId,
      title,
      spec: '',
      phase: 'todo',
      phaseAt: Date.now(),
      seqNum: 1,
    })
    .run();
  return id;
}

function usageRow(s: TestServer, model: string) {
  return s.db.select().from(tokenUsage).where(eq(tokenUsage.model, model)).get();
}

function expectRates(
  row: {
    costInput: number | null;
    costOutput: number | null;
    costCacheRead: number | null;
    costCacheWrite: number | null;
    costTotal: number | null;
  },
  factor: number,
) {
  expect(row.costInput).toBeCloseTo(0.003 * factor, 9);
  expect(row.costOutput).toBeCloseTo(0.03 * factor, 9);
  expect(row.costCacheRead).toBeCloseTo(0.0012 * factor, 9);
  expect(row.costCacheWrite).toBeCloseTo(0.03 * factor, 9);
  expect(row.costTotal).toBeCloseTo(0.0642 * factor, 9);
}

function expectUnknown(row: {
  costInput: number | null;
  costOutput: number | null;
  costCacheRead: number | null;
  costCacheWrite: number | null;
  costTotal: number | null;
}) {
  expect(row.costInput).toBeNull();
  expect(row.costOutput).toBeNull();
  expect(row.costCacheRead).toBeNull();
  expect(row.costCacheWrite).toBeNull();
  expect(row.costTotal).toBeNull();
}

describe('token usage cost backfill', () => {
  test('backfill fills missing costs once and preserves recorded zero and partial costs', async () => {
    const w = await world();
    try {
      const todoId = seedTodo(w.s, w.projectId, 'Missing costs');
      w.s.db
        .insert(buildTable)
        .values({
          id: 'build-missing',
          todoId,
          withPlan: false,
          triggerSource: 'user',
          createdAt: Date.now(),
        })
        .run();
      w.s.db
        .insert(tokenUsage)
        .values([
          { buildId: 'build-missing', model: PRICED_MODEL, ...TOKENS },
          { buildId: 'build-missing', model: UNKNOWN_MODEL, ...TOKENS },
          { buildId: 'build-missing', model: FREE_MODEL, ...TOKENS },
          {
            buildId: 'build-missing',
            model: 'stub-gw/recorded-zero',
            ...TOKENS,
            costInput: 0,
            costOutput: 0,
            costCacheRead: 0,
            costCacheWrite: 0,
            costTotal: 0,
          },
          {
            buildId: 'build-missing',
            model: 'stub-gw/partial',
            ...TOKENS,
            costInput: 0.01,
          },
        ])
        .run();
      const preserved = w.s.db
        .select()
        .from(tokenUsage)
        .all()
        .filter((row) => row.model.endsWith('/recorded-zero') || row.model.endsWith('/partial'));
      backfillTokenUsageCost(w.s.db);
      expectRates(usageRow(w.s, PRICED_MODEL)!, 1);
      expectUnknown(usageRow(w.s, UNKNOWN_MODEL)!);
      expect(usageRow(w.s, FREE_MODEL)?.costTotal).toBe(0);
      w.s.db
        .update(providerTable)
        .set({
          models: [
            { id: 'org/stub-model', name: 'Stub', cost: FREE_RATES },
            { id: 'free-model', name: 'Free', cost: RATES },
            { id: 'org/unknown-model', name: 'Now priced', cost: RATES },
            { id: 'recorded-zero', name: 'Recorded zero', cost: RATES },
            { id: 'partial', name: 'Partial', cost: RATES },
          ],
        })
        .where(eq(providerTable.id, 'prov-cost'))
        .run();
      backfillTokenUsageCost(w.s.db);
      expectRates(usageRow(w.s, PRICED_MODEL)!, 1);
      expectRates(usageRow(w.s, UNKNOWN_MODEL)!, 1);
      expect(usageRow(w.s, FREE_MODEL)?.costTotal).toBe(0);
      for (const row of preserved) expect(usageRow(w.s, row.model)).toEqual(row);
      const after = w.s.db.select().from(tokenUsage).all();
      backfillTokenUsageCost(w.s.db);
      expect(w.s.db.select().from(tokenUsage).all()).toEqual(after);
    } finally {
      w.s.dispose();
    }
  });

  test('ratesForModel rejects leading-slash model keys even if an empty providerId row exists', async () => {
    const w = await world();
    try {
      w.s.db
        .insert(providerTable)
        .values({
          id: 'prov-empty-id',
          teamId: w.s.team.id,
          kind: 'custom',
          providerId: '',
          label: 'Empty Provider',
          baseUrl: 'http://127.0.0.1:9/v1',
          api: 'openai-completions',
          authHeader: true,
          compat: { supportsDeveloperRole: false },
          models: [{ id: 'org/stub-model', name: 'Stub', cost: RATES }],
          createdBy: w.s.user.id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
      expect(ratesForModel(w.s.db, w.s.team.id, '/org/stub-model')).toBeUndefined();
      expect(ratesForModel(w.s.db, w.s.team.id, 'no-slash')).toBeUndefined();
      expect(ratesForModel(w.s.db, null, PRICED_MODEL)).toBeUndefined();
      expect(ratesForModel(w.s.db, w.s.team.id, PRICED_MODEL)).toEqual(RATES);
    } finally {
      w.s.dispose();
    }
  });

  test('upsertTokenUsageWithCost accumulates priced rates, honors non-zero reported costs, ignores all-zero entries, and preserves prior cost when unpriced', async () => {
    const w = await world();
    try {
      const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const zeroReported = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-noop',
        teamId: w.s.team.id,
        model: UNKNOWN_MODEL,
        delta: zero,
      });
      expect(usageRow(w.s, UNKNOWN_MODEL)).toBeUndefined();

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-zero-reported',
        teamId: w.s.team.id,
        model: UNKNOWN_MODEL,
        delta: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0 },
        reportedCost: zeroReported,
      });
      expectUnknown(usageRow(w.s, UNKNOWN_MODEL)!);

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-reported',
        teamId: w.s.team.id,
        model: 'stub-gw/reported-only',
        delta: zero,
        reportedCost: {
          input: 0.02,
          output: 0.03,
          cacheRead: 0.001,
          cacheWrite: 0.004,
          total: 0.055,
        },
      });
      expect(usageRow(w.s, 'stub-gw/reported-only')).toMatchObject({
        input: 0,
        output: 0,
        costInput: 0.02,
        costOutput: 0.03,
        costCacheRead: 0.001,
        costCacheWrite: 0.004,
        costTotal: 0.055,
      });

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-reported',
        teamId: w.s.team.id,
        model: 'stub-gw/reported-only',
        delta: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        reportedCost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
      });
      const updatedReported = usageRow(w.s, 'stub-gw/reported-only')!;
      expect(updatedReported.input).toBe(100);
      expect(updatedReported.output).toBe(20);
      expect(updatedReported.costInput).toBeCloseTo(0.03, 9);
      expect(updatedReported.costOutput).toBeCloseTo(0.05, 9);
      expect(updatedReported.costTotal).toBeCloseTo(0.085, 9);

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-reported',
        teamId: w.s.team.id,
        model: 'stub-gw/reported-only',
        delta: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 },
      });
      const preservedCost = usageRow(w.s, 'stub-gw/reported-only')!;
      expect(preservedCost.input).toBe(150);
      expect(preservedCost.output).toBe(30);
      expect(preservedCost.costTotal).toBeCloseTo(0.085, 9);

      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-priced',
        teamId: w.s.team.id,
        model: PRICED_MODEL,
        delta: TOKENS,
      });
      expectRates(usageRow(w.s, PRICED_MODEL)!, 1);
      upsertTokenUsageWithCost(w.s.db, {
        buildId: 'build-priced',
        teamId: w.s.team.id,
        model: PRICED_MODEL,
        delta: TOKENS,
      });
      expectRates(usageRow(w.s, PRICED_MODEL)!, 2);
    } finally {
      w.s.dispose();
    }
  });
});
