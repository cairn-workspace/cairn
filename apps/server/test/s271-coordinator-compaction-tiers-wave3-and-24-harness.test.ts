import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import {
  ANTHROPIC_LONG_TTL_MS,
  ANTHROPIC_SHORT_TTL_MS,
  COORDINATOR_COMPACT_AT,
  compactAtForModel,
  OAR_MANAGED_HARNESSES,
  type OarManagedHarnessRuntime,
  OPENAI_DEFAULT_TTL_MS,
  WORKER_COMPACT_AT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  evaluatePreTtlIdleCompaction,
  PRE_TTL_IDLE_COMPACT_LEAD_MS,
  PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS,
} from '../src/services/conversations/compaction-window.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of disposables.splice(0)) await dispose();
});

function createHarnessTestRuntime(opts: {
  readonly id: string;
  readonly supportsNativeCompact: boolean;
  readonly contextTokens: number;
  readonly contextWindow: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheWrite1h?: number;
  readonly overflowOnFirstPrompt?: boolean;
}) {
  const eventsOrder: string[] = [];
  const prompts: string[] = [];
  let sessions = 0;
  let compactCalls = 0;
  let promptCalls = 0;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id: opts.id,
    manualCompaction: opts.supportsNativeCompact
      ? { kind: 'supported', activeTurn: 'queue' }
      : { kind: 'unsupported', reason: 'test-handoff' },
    async installation() {
      return {
        kind: 'available',
        via: 'executable',
        command: `/bin/fake-${opts.id}`,
        version: '1.0.0',
      };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessions += 1;
      const sessionId = options.resume ?? `native-s271-${opts.id}-${sessions}`;
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      let cumInput = 0;
      let cumOutput = 0;
      let cumCacheRead = 0;
      let cumCacheWrite = 0;
      let cumCacheWrite1h = 0;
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
      const emit = (events: Extract<RawEvent, { kind: 'frame' }>['body']['events']) => {
        for (const observer of observers) {
          observer({
            kind: 'frame',
            seq: seq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: { type: 'assistant', native: {}, events },
          });
        }
      };

      const baseSession = {
        id: sessionId,
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: opts.supportsNativeCompact,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        events() {
          return () => {};
        },
        async prompt(input: string) {
          promptCalls += 1;
          prompts.push(input);
          const isFlush = input.includes('[memory_flush]');
          eventsOrder.push(isFlush ? 'flush' : `prompt:${promptCalls}`);
          queueMicrotask(() => {
            if (opts.overflowOnFirstPrompt && promptCalls === 1) {
              emit([
                {
                  kind: 'turn_ended',
                  outcome: {
                    kind: 'failed',
                    failure: 'provider',
                    reason: 'prompt is too long: 210000 tokens > 200000 maximum',
                  },
                },
              ]);
              return;
            }
            cumInput += 1000;
            cumOutput += 20;
            cumCacheRead += opts.cacheRead ?? 0;
            cumCacheWrite += opts.cacheWrite ?? 0;
            cumCacheWrite1h += opts.cacheWrite1h ?? 0;
            emit([
              { kind: 'text_delta', text: isFlush ? '<noop/>' : 'ok' },
              {
                kind: 'usage',
                usage: {
                  tokens: {
                    input: cumInput,
                    output: cumOutput,
                    cacheRead: cumCacheRead,
                    cacheWrite: cumCacheWrite,
                    ...(opts.cacheWrite1h !== undefined ? { cacheWrite1h: cumCacheWrite1h } : {}),
                  },
                  context: {
                    tokens: isFlush ? 10_000 : opts.contextTokens,
                    contextWindow: opts.contextWindow,
                    percent: Math.round(
                      ((isFlush ? 10_000 : opts.contextTokens) / opts.contextWindow) * 100,
                    ),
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
        async deliver() {
          return {
            landed: 'queued' as const,
            inputId: 'in-1',
            result: acceptedOutcome(seq),
          };
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: acceptedOutcome(seq) };
        },
        async abort() {
          return acceptedOutcome(seq);
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq,
        }),
        context: () => ({
          value: {
            tokens: opts.contextTokens,
            contextWindow: opts.contextWindow,
            percent: Math.round((opts.contextTokens / opts.contextWindow) * 100),
          },
          freshness: 'live' as const,
          seq,
        }),
        contextUsage: queryNull,
        status: queryIdle,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        contextBreakdown: async () => null,
        pendingInputs: () => ({ value: [], freshness: 'live' as const, seq }),
        activeTurn: () => ({ value: null, freshness: 'live' as const, seq }),
        turnState: queryIdle,
        sessionInfo: () => ({ value: null, freshness: 'live' as const, seq }),
        account: queryNull,
        mcpServers: () => ({ value: [], freshness: 'live' as const, seq }),
        skills: () => ({ value: [], freshness: 'live' as const, seq }),
        models: async () => ({ value: [], freshness: 'live' as const, seq }),
        async waitForIdle() {},
        async dispose() {},
        async [Symbol.asyncDispose]() {},
      };

      if (opts.supportsNativeCompact) {
        return {
          ...baseSession,
          async compact() {
            compactCalls += 1;
            eventsOrder.push(`native_compact:${compactCalls}`);
            const outcome = acceptedOutcome(seq);
            return {
              kind: 'completed' as const,
              request: outcome.request,
              response: outcome.response,
              frame: {
                kind: 'frame' as const,
                seq: seq++,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                body: { type: 'assistant' as const, native: {}, events: [] },
              },
            };
          },
        };
      }
      return baseSession;
    },
  };

  return {
    runtime,
    eventsOrder,
    prompts,
    getSessions: () => sessions,
    getCompactCalls: () => compactCalls,
  };
}

function seedThread(s: ReturnType<typeof bootServer>, threadId: string) {
  const ts = nowMs();
  const chiefId = `chief-${threadId}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: ts,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: `Thread ${threadId}`,
      createdAt: ts,
      updatedAt: ts,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: ts,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

describe('s271: window-scaled compaction tiers, Wave 3 pre-TTL idle compaction, and 24-harness MEMORY.md flush', () => {
  test('window-scaled compactAtForModel removes per-model Haiku 5.5 hardcoding and scales uniformly', () => {
    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 200_000 })).toBe(
      COORDINATOR_COMPACT_AT,
    );
    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 272_000 })).toBe(231_200);
    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 400_000 })).toBe(300_000);
    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 1_000_000 })).toBe(367_000);

    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 1_000_000,
        modelId: 'anthropic/claude-haiku-5-5',
      }),
    ).toBe(367_000);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 1_000_000,
        modelId: 'claude-haiku-5.5',
      }),
    ).toBe(320_000);
    expect(
      compactAtForModel({
        kind: 'coordinator',
        contextWindow: 200_000,
        modelId: 'anthropic/claude-haiku-5-5',
      }),
    ).toBe(COORDINATOR_COMPACT_AT);
    expect(
      compactAtForModel({
        kind: 'task',
        contextWindow: 200_000,
        modelId: 'anthropic/claude-haiku-5-5',
      }),
    ).toBe(WORKER_COMPACT_AT);
  });

  test('Wave 3 evaluatePreTtlIdleCompaction only enables on 1h TTL + >=200K context + warm cacheRead > 0 (~54m)', () => {
    expect(PRE_TTL_IDLE_COMPACT_MIN_CONTEXT_TOKENS).toBe(200_000);
    expect(PRE_TTL_IDLE_COMPACT_LEAD_MS).toBe(6 * 60_000);

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 220_000,
        cacheRead: 120_000,
      }),
    ).toEqual({
      eligible: true,
      delayMs: 54 * 60_000,
      reason: 'eligible',
    });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_SHORT_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 120_000,
      }),
    ).toEqual({
      eligible: false,
      delayMs: null,
      reason: 'ttl_not_1h',
    });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: OPENAI_DEFAULT_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 120_000,
      }),
    ).toEqual({
      eligible: false,
      delayMs: null,
      reason: 'ttl_not_1h',
    });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 199_999,
        cacheRead: 120_000,
      }),
    ).toEqual({
      eligible: false,
      delayMs: null,
      reason: 'below_context_floor',
    });

    expect(
      evaluatePreTtlIdleCompaction({
        ttlMs: ANTHROPIC_LONG_TTL_MS,
        contextTokens: 250_000,
        cacheRead: 0,
      }),
    ).toEqual({
      eligible: false,
      delayMs: null,
      reason: 'no_warm_cache_hit',
    });
  });

  test('all 24 OAR harnesses run silent MEMORY.md flush BEFORE compaction on both native and handoff routes', async () => {
    expect(OAR_MANAGED_HARNESSES.length).toBe(24);
    const s = bootServer({});
    disposables.push(() => s.dispose());

    for (let i = 0; i < OAR_MANAGED_HARNESSES.length; i += 1) {
      const harnessId = OAR_MANAGED_HARNESSES[i]!.id as OarManagedHarnessRuntime;
      const supportsNativeCompact = i % 2 === 0;
      const scripted = createHarnessTestRuntime({
        id: harnessId,
        supportsNativeCompact,
        contextTokens: 370_000,
        contextWindow: 1_000_000,
      });
      const registry = createCoordinatorRuntimeRegistry({
        overrides: { [harnessId]: scripted.runtime },
      });
      const store = new OarStreamStore({
        db: s.db,
        streamsDir: join(s.dataDir, `streams-s271-${harnessId}`),
      });
      const supervisor = new OarCoordinatorSupervisor({
        db: s.db,
        box: s.secretBox,
        store,
        dataDir: s.dataDir,
        streamsDir: join(s.dataDir, `streams-s271-${harnessId}`),
        attachmentsDir: join(s.dataDir, `att-s271-${harnessId}`),
        machineHub: s.machineHub,
        registry,
      });
      disposables.push(() => supervisor.disposeAll());

      const threadId = `thread-s271-${harnessId}`;
      seedThread(s, threadId);

      await supervisor.runTurn({
        teamId: s.team.id,
        threadId,
        kind: 'user',
        prompt: `turn 1 on ${harnessId}`,
        runtime: harnessId,
        model: 'anthropic/claude-opus-5-5',
      });

      const record = await supervisor.compactThread(threadId, 'context_threshold');
      expect(record).toEqual({
        route: supportsNativeCompact ? 'native' : 'handoff',
        trigger: 'context_threshold',
        flush: 'done',
      });
      expect(scripted.prompts.some((p) => p.includes(COORDINATOR_MEMORY_FLUSH_PROMPT))).toBe(true);
      if (supportsNativeCompact) {
        expect(scripted.eventsOrder.indexOf('flush')).toBeLessThan(
          scripted.eventsOrder.indexOf('native_compact:1'),
        );
      } else {
        expect(scripted.getSessions()).toBe(2);
      }

      const row = s.db
        .select({ memoryFlushedAt: chiefThread.memoryFlushedAt })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get();
      expect(row?.memoryFlushedAt).toBeTypeOf('number');
    }
  });

  test('overflow compaction records skipped_overflow (never not_needed) on native route', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const scripted = createHarnessTestRuntime({
      id: 'pi',
      supportsNativeCompact: true,
      contextTokens: 205_000,
      contextWindow: 200_000,
      overflowOnFirstPrompt: true,
    });
    const store = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-s271-overflow'),
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-s271-overflow'),
      attachmentsDir: join(s.dataDir, 'att-s271-overflow'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = 'thread-s271-overflow';
    seedThread(s, threadId);

    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'trigger overflow',
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-5-5',
    });
    expect(res.status).toBe('completed');
    const report = supervisor.harnessReport(threadId);
    expect(report?.compactions).toEqual([
      { route: 'native', trigger: 'context_overflow', flush: 'skipped_overflow' },
    ]);
  });

  test('Wave 3 pre-TTL idle compaction fires at ~54m on 1h TTL with warm cache, and is disabled on 5m TTL', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    const longScripted = createHarnessTestRuntime({
      id: 'pi',
      supportsNativeCompact: true,
      contextTokens: 240_000,
      contextWindow: 1_000_000,
      cacheRead: 180_000,
      cacheWrite: 10_000,
      cacheWrite1h: 10_000,
    });
    const longStore = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-s271-wave3-1h'),
    });
    const longSupervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store: longStore,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-s271-wave3-1h'),
      attachmentsDir: join(s.dataDir, 'att-s271-wave3-1h'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: longScripted.runtime } }),
      env: { CAIRN_PI_CACHE_RETENTION: 'long' },
      preTtlIdleDelayOverrideMs: 25,
    });
    disposables.push(() => longSupervisor.disposeAll());

    const thread1h = 'thread-s271-wave3-1h';
    seedThread(s, thread1h);

    await longSupervisor.runTurn({
      teamId: s.team.id,
      threadId: thread1h,
      kind: 'user',
      prompt: 'warm 1h cache turn',
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-5-5',
    });

    await new Promise((r) => setTimeout(r, 120));
    const report1h = longSupervisor.harnessReport(thread1h);
    expect(report1h?.compactions).toEqual([
      { route: 'native', trigger: 'idle_pre_ttl', flush: 'done' },
    ]);
    expect(longScripted.prompts.some((p) => p.includes(COORDINATOR_MEMORY_FLUSH_PROMPT))).toBe(
      true,
    );

    const shortScripted = createHarnessTestRuntime({
      id: 'pi',
      supportsNativeCompact: true,
      contextTokens: 240_000,
      contextWindow: 1_000_000,
      cacheRead: 180_000,
      cacheWrite: 10_000,
    });
    const shortStore = new OarStreamStore({
      db: s.db,
      streamsDir: join(s.dataDir, 'streams-s271-wave3-5m'),
    });
    const shortSupervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store: shortStore,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-s271-wave3-5m'),
      attachmentsDir: join(s.dataDir, 'att-s271-wave3-5m'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: shortScripted.runtime } }),
      env: { CAIRN_PI_CACHE_RETENTION: 'short' },
      preTtlIdleDelayOverrideMs: 25,
    });
    disposables.push(() => shortSupervisor.disposeAll());

    const thread5m = 'thread-s271-wave3-5m';
    seedThread(s, thread5m);

    await shortSupervisor.runTurn({
      teamId: s.team.id,
      threadId: thread5m,
      kind: 'user',
      prompt: '5m ttl turn should not idle compact',
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-5-5',
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(shortSupervisor.harnessReport(thread5m)?.compactions).toEqual([]);
  });

  test('Wave 3 pre-TTL idle compaction timer is cancelled when a new user turn arrives before expiry', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());

    let turnCount = 0;
    const baseRuntime = createHarnessTestRuntime({
      id: 'pi',
      supportsNativeCompact: true,
      contextTokens: 240_000,
      contextWindow: 1_000_000,
      cacheRead: 180_000,
      cacheWrite: 10_000,
      cacheWrite1h: 10_000,
    });
    const cancellingSupervisor = new OarCoordinatorSupervisor({
      db: s.db,
      box: s.secretBox,
      store: new OarStreamStore({
        db: s.db,
        streamsDir: join(s.dataDir, 'streams-s271-wave3-cancel'),
      }),
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams-s271-wave3-cancel'),
      attachmentsDir: join(s.dataDir, 'att-s271-wave3-cancel'),
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: baseRuntime.runtime } }),
      env: { CAIRN_PI_CACHE_RETENTION: 'long' },
      preTtlIdleDelayOverrideMs: 80,
    });
    disposables.push(() => cancellingSupervisor.disposeAll());

    const threadId = 'thread-s271-wave3-cancel';
    seedThread(s, threadId);

    await cancellingSupervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: `turn ${++turnCount}`,
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-5-5',
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(cancellingSupervisor.harnessReport(threadId)?.compactions).toEqual([]);

    await cancellingSupervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: `turn ${++turnCount}`,
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-5-5',
    });

    await new Promise((r) => setTimeout(r, 45));
    expect(cancellingSupervisor.harnessReport(threadId)?.compactions).toEqual([]);

    await new Promise((r) => setTimeout(r, 90));
    expect(cancellingSupervisor.harnessReport(threadId)?.compactions).toEqual([
      { route: 'native', trigger: 'idle_pre_ttl', flush: 'done' },
    ]);
  });
});
