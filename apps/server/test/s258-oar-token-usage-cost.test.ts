import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type {
  AvailableInstallation,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
} from '@botiverse/oar';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  build as buildTable,
  chiefThread,
  chiefTurnUsage,
  provider as providerTable,
  session as sessionTable,
  todo as todoTable,
  tokenUsage,
} from '../src/db/schema.js';
import { conversationUsage } from '../src/services/conversations/conversation-usage.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  backfillTokenUsageCost,
  costFromRates,
} from '../src/services/providers/token-usage-cost.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { bootServer, postProject, type TestServer } from './helpers.js';

const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const PRICED_MODEL = 'anthropic-ultra/claude-sonnet-5-5';
const UNPRICED_MODEL = 'unpriced-gw/mystery-model';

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
      id: 'prov-s258',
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

function createScriptedUsageRuntime(
  turnTokens: readonly {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  }[],
): Runtime {
  const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
  let turnIndex = 0;
  return {
    ...basePiRuntime,
    id: 'pi',
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      const sessionId = options.resume ?? 'native-s258-1';
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const queryIdle = () => ({
        value: { kind: 'idle' as const },
        freshness: 'live' as const,
        seq,
      });
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq });
      const acceptedOutcome = (s: number) => ({
        kind: 'accepted' as const,
        inputId: `in-${s}`,
        seq: s,
        requestId: `req-${s}`,
        request: {
          kind: 'request' as const,
          id: `req-${s}`,
          seq: s,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          direction: 'toRuntime' as const,
          body: { kind: 'native' as const, type: 'control', native: {} },
        },
        response: {
          kind: 'response' as const,
          requestId: `req-${s}`,
          seq: s,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { kind: 'answered' as const, native: {} },
        },
      });
      const recorded: RawEvent[] = [];
      const emit = (events: Extract<RawEvent, { kind: 'frame' }>['body']['events']) => {
        const frame: RawEvent = {
          kind: 'frame',
          seq: seq++,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { type: 'assistant', native: {}, events },
        };
        recorded.push(frame);
        for (const observer of observers) {
          observer(frame);
        }
      };
      const session: Session = {
        id: sessionId,
        placement: null,
        capabilities: {
          queue: { durable: false },
          attribution: 'none',
          images: false,
        },
        rawEvents(observer) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        events() {
          return () => {};
        },
        records() {
          return recorded;
        },
        graph() {
          return { nodes: [], edges: [] };
        },
        async prompt() {
          const sample = turnTokens[Math.min(turnIndex, turnTokens.length - 1)] ?? {
            input: 1000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
          };
          turnIndex += 1;
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: 'done' },
              {
                kind: 'usage',
                usage: {
                  tokens: sample,
                  context: {
                    tokens: sample.input,
                    contextWindow: 200_000,
                    percent: sample.input / 200_000,
                  },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return acceptedOutcome(seq);
        },
        async queue() {
          return acceptedOutcome(seq);
        },
        async steerOrQueue() {
          return { landed: 'queued', result: acceptedOutcome(seq) };
        },
        async deliver() {
          return { landed: 'prompted', inputId: `in-${seq}`, result: acceptedOutcome(seq) };
        },
        async abort() {
          return acceptedOutcome(seq);
        },
        model() {
          return { value: options.model ?? null, freshness: 'live', seq };
        },
        effort() {
          return queryNull();
        },
        serviceTier() {
          return queryNull();
        },
        usage() {
          return { value: { total: null }, freshness: 'live', seq };
        },
        contextUsage() {
          return queryNull();
        },
        status() {
          return queryIdle();
        },
        async dispose() {},
      };
      return session;
    },
  };
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('s258 OAR token_usage cost population, backfill, and conversationUsage parity', () => {
  test('OAR Coordinator populates and accumulates cost columns on token_usage', async () => {
    const server = bootServer();
    seedPricedProvider(server);

    const dataDir = mkdtempSync(join(tmpdir(), 's258-coord-'));
    disposables.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const now = Date.now();
    const threadId = 'chief-s258-coord-1';
    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: `chief-${server.team.id}`,
        userId: server.user.id,
        teamId: server.team.id,
        title: 'Coordinator Cost Test',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-s258-coord-1',
        sessionOpenedAt: now,
      })
      .run();

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(dataDir, 'streams') }),
      streamsDir: join(dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          pi: createScriptedUsageRuntime([
            { input: 350_000, output: 10_000, cacheRead: 200_000, cacheWrite: 50_000 },
            { input: 850_000, output: 30_000, cacheRead: 500_000, cacheWrite: 100_000 },
          ]),
        },
      }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'msg-s258-1',
      model: PRICED_MODEL,
    });

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2',
      messageId: 'msg-s258-2',
      model: PRICED_MODEL,
    });

    const row = server.db
      .select()
      .from(tokenUsage)
      .where(and(eq(tokenUsage.buildId, threadId), eq(tokenUsage.model, PRICED_MODEL)))
      .get();

    const expected = costFromRates(
      { input: 250_000, output: 30_000, cacheRead: 500_000, cacheWrite: 100_000 },
      RATES,
    );
    expect(row).toBeDefined();
    expect(row?.costInput).toBeCloseTo(expected.costInput, 8);
    expect(row?.costOutput).toBeCloseTo(expected.costOutput, 8);
    expect(row?.costCacheRead).toBeCloseTo(expected.costCacheRead, 8);
    expect(row?.costCacheWrite).toBeCloseTo(expected.costCacheWrite, 8);
    expect(row?.costTotal).toBeCloseTo(expected.costTotal, 8);
  });

  test('OAR Coordinator stores the uncached part of an input that already counts the cache', async () => {
    const server = bootServer();
    seedPricedProvider(server);
    const dataDir = mkdtempSync(join(tmpdir(), 's258-coord-uncached-'));
    disposables.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const now = Date.now();
    const threadId = 'chief-s258-coord-uncached';
    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: `chief-${server.team.id}`,
        userId: server.user.id,
        teamId: server.team.id,
        title: 'Uncached input',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-s258-coord-uncached',
        sessionOpenedAt: now,
      })
      .run();
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(dataDir, 'streams') }),
      streamsDir: join(dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          pi: createScriptedUsageRuntime([
            { input: 99_657, output: 353, cacheRead: 91_707, cacheWrite: 0 },
          ]),
        },
      }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'msg-s258-uncached',
      model: PRICED_MODEL,
    });

    const row = server.db
      .select()
      .from(tokenUsage)
      .where(and(eq(tokenUsage.buildId, threadId), eq(tokenUsage.model, PRICED_MODEL)))
      .get();
    expect(row).toMatchObject({ input: 7_950, output: 353, cacheRead: 91_707, cacheWrite: 0 });
    const ledger = server.db
      .select()
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.threadId, threadId))
      .get();
    expect(ledger).toMatchObject({ input: 7_950, cacheRead: 91_707 });
    expect(row?.costInput).toBeCloseTo((7_950 * RATES.input) / 1_000_000, 8);
  });

  test('OAR Worker stream append populates and accumulates cost columns on token_usage', async () => {
    const server = bootServer();
    seedPricedProvider(server);

    const dataDir = mkdtempSync(join(tmpdir(), 's258-worker-'));
    disposables.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const store = new OarStreamStore({ db: server.db, streamsDir: join(dataDir, 'streams') });
    const sessionId = 'sess-s258-worker-1';
    const now = Date.now();
    server.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: server.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'usage',
          payload: {
            model: PRICED_MODEL,
            tokens: { input: 340_000, output: 20_000, cacheRead: 100_000, cacheWrite: 40_000 },
          },
        },
        {
          oarSeq: 1,
          at: now + 100,
          kind: 'usage',
          payload: {
            model: PRICED_MODEL,
            tokens: { input: 880_000, output: 60_000, cacheRead: 300_000, cacheWrite: 80_000 },
          },
        },
      ],
    });

    const row = server.db
      .select()
      .from(tokenUsage)
      .where(and(eq(tokenUsage.buildId, sessionId), eq(tokenUsage.model, PRICED_MODEL)))
      .get();

    const expected = costFromRates(
      { input: 500_000, output: 60_000, cacheRead: 300_000, cacheWrite: 80_000 },
      RATES,
    );
    expect(row).toBeDefined();
    expect(row?.costInput).toBeCloseTo(expected.costInput, 8);
    expect(row?.costOutput).toBeCloseTo(expected.costOutput, 8);
    expect(row?.costCacheRead).toBeCloseTo(expected.costCacheRead, 8);
    expect(row?.costCacheWrite).toBeCloseTo(expected.costCacheWrite, 8);
    expect(row?.costTotal).toBeCloseTo(expected.costTotal, 8);
  });

  test('backfillTokenUsageCost backfills chief_thread, OAR worker session, and build rows', async () => {
    const server = bootServer();
    seedPricedProvider(server);

    const projectId = await postProject(server.app);
    const now = Date.now();
    const threadId = 'chief-s258-backfill';
    const sessionId = 'sess-s258-backfill';
    const todoId = 'todo-s258-backfill';
    const buildId = 'build-s258-backfill';

    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: `chief-${server.team.id}`,
        userId: server.user.id,
        teamId: server.team.id,
        title: 'Backfill Thread',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-s258-bf-thread',
        sessionOpenedAt: now,
      })
      .run();
    server.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: server.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'completed',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    server.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: server.team.id,
        projectId,
        title: 'Backfill Todo',
        spec: '',
        phase: 'todo',
        phaseAt: now,
        seqNum: 1,
      })
      .run();
    server.db
      .insert(buildTable)
      .values({ id: buildId, todoId, withPlan: false, triggerSource: 'user', createdAt: now })
      .run();

    const sample = { input: 100_000, output: 10_000, cacheRead: 200_000, cacheWrite: 50_000 };
    server.db
      .insert(tokenUsage)
      .values([
        { buildId: threadId, model: PRICED_MODEL, ...sample },
        { buildId: threadId, model: UNPRICED_MODEL, ...sample },
        { buildId: sessionId, model: PRICED_MODEL, ...sample },
        { buildId, model: PRICED_MODEL, ...sample },
      ])
      .run();

    backfillTokenUsageCost(server.db);

    const expected = costFromRates(sample, RATES);
    for (const id of [threadId, sessionId, buildId]) {
      const pricedRow = server.db
        .select()
        .from(tokenUsage)
        .where(and(eq(tokenUsage.buildId, id), eq(tokenUsage.model, PRICED_MODEL)))
        .get();
      expect(pricedRow?.costTotal).toBeCloseTo(expected.costTotal, 8);
    }

    const unpricedRow = server.db
      .select()
      .from(tokenUsage)
      .where(and(eq(tokenUsage.buildId, threadId), eq(tokenUsage.model, UNPRICED_MODEL)))
      .get();
    expect(unpricedRow?.costTotal).toBeNull();
  });

  test('conversationUsage resolves cost fallback when costTotal is null and matches dailyUsage', async () => {
    const server = bootServer();
    seedPricedProvider(server);

    const now = Date.now();
    const threadId = 'chief-s258-parity';
    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: `chief-${server.team.id}`,
        userId: server.user.id,
        teamId: server.team.id,
        title: 'Parity Thread',
        createdAt: now,
        updatedAt: now,
        lastTurnAt: now,
        sessionId: 'sess-s258-parity',
        sessionOpenedAt: now,
      })
      .run();

    const sample = { input: 800_000, output: 40_000, cacheRead: 2_000_000, cacheWrite: 200_000 };
    server.db
      .insert(tokenUsage)
      .values({ buildId: threadId, model: PRICED_MODEL, ...sample })
      .run();

    const daily = dailyUsage(server.db, server.team.id, { days: 14, tz: 'Asia/Shanghai', now });
    const convs = conversationUsage(server.db, server.team.id);

    const dailyCost = daily.days.reduce((sum, day) => sum + (day.cost ?? 0), 0);
    const expected = costFromRates(sample, RATES).costTotal;
    expect(dailyCost).toBeCloseTo(expected, 8);

    const entry = convs.conversations.find((c) => c.id === threadId);
    expect(entry).toBeDefined();
    expect(entry?.cost).not.toBeNull();
    expect(entry?.cost ?? 0).toBeCloseTo(dailyCost, 8);
    expect(entry?.models[0]?.cost ?? 0).toBeCloseTo(dailyCost, 8);

    const res = await server.app.request(`/api/teams/${server.team.id}/usage/conversations`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      conversations: Array<{ id: string; cost: number | null }>;
    };
    const apiEntry = body.conversations.find((c) => c.id === threadId);
    expect(apiEntry?.cost ?? 0).toBeCloseTo(dailyCost, 8);
  });

  test('structural invariant: token-usage-cost.ts is the sole direct tokenUsage insert site', () => {
    const srcRoot = join(import.meta.dirname, '..', 'src');
    const offenders: string[] = [];
    for (const filePath of walkTsFiles(srcRoot)) {
      const rel = relative(srcRoot, filePath).replace(/\\/g, '/');
      if (rel === 'services/providers/token-usage-cost.ts') continue;
      const content = readFileSync(filePath, 'utf8');
      if (/\.insert\(\s*tokenUsage\s*\)/.test(content)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
