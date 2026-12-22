import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { chiefDigestThreadId } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefThread,
  chiefTurnUsage,
  project as projectTable,
  provider as providerTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  setCoordinatorPrewarm,
  setCoordinatorWake,
} from '../src/services/coordinator/coordinator-context.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, req, seedRoute, type TestServer } from './helpers.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  setCoordinatorPrewarm?.(() => {});
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function createDeferred(): Deferred {
  let resolveFn: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function seedStubProvider(s: TestServer): void {
  const ts = nowMs();
  s.db
    .insert(providerTable)
    .values({
      id: 'provider-s5988-prewarm',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://localhost:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  seedRoute(s, 'coordinator', {
    provider: 'stub-gw',
    modelId: 'stub-model',
  });
}

function seedProject(s: TestServer, id: string, opts: { archivedAt?: number | null } = {}): string {
  s.db
    .insert(projectTable)
    .values({
      id,
      teamId: s.team.id,
      name: `Project ${id}`,
      archivedAt: opts.archivedAt ?? null,
    })
    .run();
  return id;
}

function seedThread(
  s: TestServer,
  id: string,
  opts: { projectId?: string | null; archivedAt?: number | null } = {},
): string {
  const ts = nowMs();
  const chiefRow = ensureChief(s.svc, s.team.id);
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: opts.projectId ?? null,
      title: `Thread ${id}`,
      createdAt: ts,
      updatedAt: ts,
      archivedAt: opts.archivedAt ?? null,
      sessionRuntime: 'pi',
      sessionId: `sess-${id}`,
      sessionOpenedAt: ts,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return id;
}

function makeFakeRuntime(
  opts: {
    readonly onOpen?: (sessionId: string) => void;
    readonly contextTokensByTurn?: readonly number[];
    readonly contextWindow?: number;
    readonly flushStarted?: Deferred;
    readonly flushGate?: Deferred;
  } = {},
): Runtime {
  let sessionCounter = 0;
  let mainTurnIndex = 0;
  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  return {
    ...baseRuntime,
    id: 'pi',
    manualCompaction: { kind: 'supported', activeTurn: 'reject' },
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessionCounter += 1;
      const sessionId = options.resume ?? `s5988-sess-${sessionCounter}`;
      opts.onOpen?.(sessionId);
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

      return {
        id: sessionId,
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: true,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(fn: (record: RawEvent) => void) {
          observers.add(fn);
          return () => {
            observers.delete(fn);
          };
        },
        events() {
          return () => {};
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
        async prompt(text: string) {
          if (text.includes(COORDINATOR_MEMORY_FLUSH_PROMPT)) {
            opts.flushStarted?.resolve();
            if (opts.flushGate) {
              await opts.flushGate.promise;
            }
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: '<noop/>' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
            return acceptedOutcome(seq);
          }
          const turnTokens =
            opts.contextTokensByTurn?.[mainTurnIndex] ??
            opts.contextTokensByTurn?.[opts.contextTokensByTurn.length - 1] ??
            20_000;
          mainTurnIndex += 1;
          const ctxWindow = opts.contextWindow ?? 200_000;
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: `reply-${mainTurnIndex}` },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: turnTokens, output: 100 },
                  context: {
                    tokens: turnTokens,
                    contextWindow: ctxWindow,
                    percent: Math.round((turnTokens / ctxWindow) * 100),
                  },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return acceptedOutcome(seq);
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
        contextUsage: queryNull,
        status: queryIdle,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {},
      };
    },
  };
}

describe('s5988 project-switch prewarm and three-state TTFT diagnostics', () => {
  test('coordinator.prewarmThread prewarms active project channel threads and skips archived or side threads', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedStubProvider(s);

    const activeProjectId = seedProject(s, 'proj-active');
    const archivedProjectId = seedProject(s, 'proj-archived', { archivedAt: nowMs() });

    const activeProjThread = seedThread(s, 'thread-proj-active', { projectId: activeProjectId });
    const archivedThread = seedThread(s, 'thread-archived', {
      projectId: activeProjectId,
      archivedAt: nowMs(),
    });
    const archivedProjThread = seedThread(s, 'thread-archived-proj', {
      projectId: archivedProjectId,
    });
    const digestThread = seedThread(s, chiefDigestThreadId('daily'));

    const opened: string[] = [];
    const runtime = makeFakeRuntime({ onOpen: (sid) => opened.push(sid) });
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      logger: silentLogger,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    });
    const coordinator = startCoordinator({
      machine: { ...s.svc, attachmentsDir: s.attachmentsDir },
      storageDir: join(s.dataDir, 'streams'),
      supervisor,
      logger: silentLogger,
      prewarmMainThreads: false,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    coordinator.prewarmThread(archivedThread);
    coordinator.prewarmThread(archivedProjThread);
    coordinator.prewarmThread(digestThread);
    await new Promise((r) => setTimeout(r, 30));
    expect(opened).toHaveLength(0);

    coordinator.prewarmThread(activeProjThread);
    await new Promise((r) => setTimeout(r, 50));
    expect(supervisor.hasSession(activeProjThread)).toBe(true);
    expect(opened).toHaveLength(1);

    coordinator.prewarmThread(activeProjThread);
    await new Promise((r) => setTimeout(r, 30));
    expect(opened).toHaveLength(1);
  });

  test('HTTP chief thread and project channel endpoints trigger prewarmCoordinator', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const projectId = seedProject(s, 'proj-http-prewarm');
    const prewarmed: string[] = [];
    setCoordinatorPrewarm((threadId) => {
      prewarmed.push(threadId);
    });

    const openChannelRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/channels/${projectId}`,
      {},
    );
    expect(openChannelRes.status).toBe(201);
    const channelThread = (await openChannelRes.json()) as { id: string };
    expect(prewarmed).toContain(channelThread.id);

    prewarmed.length = 0;
    const getChiefRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief?threadId=${encodeURIComponent(channelThread.id)}`,
    );
    expect(getChiefRes.status).toBe(200);
    expect(prewarmed).toContain(channelThread.id);

    prewarmed.length = 0;
    const getThreadRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief/threads/${encodeURIComponent(channelThread.id)}`,
    );
    expect(getThreadRes.status).toBe(200);
    expect(prewarmed).toContain(channelThread.id);
  });

  test('turns executed while shadow compaction is in flight classify into the compacting TTFT bucket', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedStubProvider(s);
    const threadId = seedThread(s, 'thread-shadow-ttft');

    const flushStarted = createDeferred();
    const flushGate = createDeferred();
    const runtime = makeFakeRuntime({
      contextTokensByTurn: [140_000, 1_000],
      contextWindow: 200_000,
      flushStarted,
      flushGate,
    });
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      logger: silentLogger,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    });
    disposables.push(() => {
      flushGate.resolve();
      return supervisor.disposeAll();
    });

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'first turn triggers shadow compaction',
      provider: 'stub-gw',
      model: 'stub-gw/stub-model',
    });
    await flushStarted.promise;
    expect(supervisor.shadowCompactionState(threadId)?.state).toBe('preparing');

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'second turn during active shadow compaction',
      provider: 'stub-gw',
      model: 'stub-gw/stub-model',
    });

    const metrics = supervisor.getTtftMetrics();
    expect(metrics.cold.count).toBe(1);
    expect(metrics.compacting.count).toBe(1);
    expect(metrics.hot.count).toBe(0);
    flushGate.resolve();
  });

  test('GET /api/teams/:id/chief/diagnostics exposes live and historical TTFT P50/P95 metrics', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedStubProvider(s);
    const threadId = seedThread(s, 'thread-diag-ttft');

    const ts = nowMs();
    s.db
      .insert(chiefTurnUsage)
      .values([
        {
          stepId: 'step-ttft-1',
          threadId,
          model: 'stub-gw/stub-model',
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          ttftMs: 120,
          createdAt: ts,
        },
        {
          stepId: 'step-ttft-2',
          threadId,
          model: 'stub-gw/stub-model',
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          ttftMs: 360,
          createdAt: ts + 1,
        },
      ])
      .run();

    const runtime = makeFakeRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      dataDir: s.dataDir,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      logger: silentLogger,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());
    s.ctx.oarCoordinatorSupervisor = supervisor;

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'cold turn',
      provider: 'stub-gw',
      model: 'stub-gw/stub-model',
    });
    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hot turn',
      provider: 'stub-gw',
      model: 'stub-gw/stub-model',
    });

    const res = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief/diagnostics?threadId=${encodeURIComponent(threadId)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      coordinator: { shadowCompaction?: { state: string } | null };
      ttftMetrics?: {
        live: {
          overall: { count: number; p50Ms: number | null; p95Ms: number | null };
          cold: { count: number };
          hot: { count: number };
          compacting: { count: number };
        };
        persisted: { overall: { count: number; p50Ms: number | null; p95Ms: number | null } };
      };
    };

    expect(body.coordinator.shadowCompaction).toEqual({
      state: 'idle',
      incrementalTurns: 0,
      processingQueue: false,
    });
    expect(body.ttftMetrics?.live.overall.count).toBe(2);
    expect(body.ttftMetrics?.live.cold.count).toBe(1);
    expect(body.ttftMetrics?.live.hot.count).toBe(1);
    expect(body.ttftMetrics?.persisted.overall.count).toBeGreaterThanOrEqual(2);
    expect(body.ttftMetrics?.persisted.overall.p50Ms).not.toBeNull();
  });
});
