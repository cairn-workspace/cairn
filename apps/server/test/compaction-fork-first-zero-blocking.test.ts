import { join } from 'node:path';
import {
  type AvailableInstallation,
  type OarRuntimeClient,
  type RawEvent,
  type Runtime,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  createWorkerForkSummarizer,
  WorkerCompactionEngine,
} from '../src/services/oar/worker-compaction.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function createDeferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createForkTestRuntime(opts: {
  readonly forkSupported: boolean;
  readonly forkStarted?: ReturnType<typeof createDeferred>;
  readonly forkGate?: ReturnType<typeof createDeferred>;
}) {
  const openedOptions: SessionOptions[] = [];
  const sessionPrompts = new Map<string, string[]>();
  const forkedSessionIds: string[] = [];
  let counter = 0;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id: 'pi',
    refusedSessionOptions: {},
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      openedOptions.push({ ...options });
      const isFork = options.fork !== undefined;
      if (isFork && !opts.forkSupported) {
        throw new UnsupportedOptionError('fork', 'harness does not support session fork');
      }
      counter += 1;
      const sessionId = isFork ? `fork-sess-${counter}` : `main-sess-${counter}`;
      if (isFork) forkedSessionIds.push(sessionId);
      const prompts: string[] = [];
      sessionPrompts.set(sessionId, prompts);
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq });
      const acceptedOutcome = (next: number) => ({
        kind: 'accepted' as const,
        inputId: `in-${next}`,
        seq: next,
        requestId: `req-${next}`,
        request: {
          kind: 'request' as const,
          id: `req-${next}`,
          seq: next,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          direction: 'toRuntime' as const,
          body: { kind: 'native' as const, type: 'control', native: {} },
        },
        response: {
          kind: 'response' as const,
          requestId: `req-${next}`,
          seq: next,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { kind: 'answered' as const, native: {} },
        },
      });
      const emit = (events: Extract<RawEvent, { kind: 'frame' }>['body']['events']) => {
        for (const fn of [...observers]) {
          fn({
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
        runtime: 'pi',
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: false,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        contextUsage: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq,
        }),
        status: () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq }),
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        events() {
          return () => {};
        },
        rawEvents(observer: (r: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(input: string) {
          prompts.push(input);
          const mySeq = seq++;
          const fire = () => {
            emit([
              {
                kind: 'text_delta',
                text: isFork ? 'Forked summary text' : `${sessionId}:reply:${input.slice(0, 40)}`,
              },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 },
                  context: { tokens: 1000, contextWindow: 200_000, percent: 1 },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          };
          if (isFork) {
            void (async () => {
              opts.forkStarted?.resolve();
              if (opts.forkGate) await opts.forkGate.promise;
              fire();
            })();
          } else {
            queueMicrotask(fire);
          }
          return acceptedOutcome(mySeq);
        },
        async deliver(input: string) {
          prompts.push(input);
          const next = ++seq;
          return {
            landed: 'queued' as const,
            inputId: `in-${next}`,
            result: acceptedOutcome(next),
          };
        },
        async queue() {
          return acceptedOutcome(++seq);
        },
        async steerOrQueue() {
          const next = ++seq;
          return {
            landed: 'queued' as const,
            inputId: `in-${next}`,
            result: acceptedOutcome(next),
          };
        },
        async interrupt() {
          return acceptedOutcome(++seq);
        },
        async abort() {
          return acceptedOutcome(++seq);
        },
        async dispose() {
          observers.clear();
        },
      };
    },
  };
  return { runtime, openedOptions, sessionPrompts, forkedSessionIds };
}

describe('fork-first zero-blocking shadow compaction (#8575)', () => {
  test('Coordinator Path 1 forks without locking main session and preserves concurrent incremental turns', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const forkStarted = createDeferred();
    const forkGate = createDeferred();
    disposables.push(() => forkGate.resolve());
    const harness = createForkTestRuntime({ forkSupported: true, forkStarted, forkGate });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: harness.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    const ts = nowMs();
    const threadId = `thread-fork-p1-${ts}`;
    server.db
      .insert(chief)
      .values({ id: 'chief-p1', teamId: server.team.id, userId: server.user.id, createdAt: ts })
      .run();
    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-p1',
        teamId: server.team.id,
        userId: server.user.id,
        sessionId: `sess-${threadId}`,
        sessionOpenedAt: ts,
        title: 'Fork Path 1',
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const first = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'initial warm turn',
    });
    expect(first.status).toBe('completed');

    const compactPromise = supervisor.compactThread(threadId, 'idle_pre_ttl');
    await forkStarted.promise;

    expect(harness.forkedSessionIds.length).toBe(1);
    expect(harness.openedOptions.find((o) => o.fork !== undefined)?.resume).toBe('main-sess-1');
    const stateDuring = supervisor.shadowCompactionState(threadId);
    expect(stateDuring?.state).toBe('preparing');
    expect(stateDuring?.processingQueue).toBe(false);

    const concurrent = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'urgent concurrent message while compacting',
    });
    expect(concurrent.status).toBe('completed');
    expect(concurrent.assistantText).toContain('main-sess-1');

    forkGate.resolve();
    const record = await compactPromise;
    expect(record.trigger).toBe('idle_pre_ttl');

    const afterSwap = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'follow-up after swap',
    });
    expect(afterSwap.status).toBe('completed');
    expect(afterSwap.assistantText).not.toContain('main-sess-1');
    const swappedPrompts = [...harness.sessionPrompts.entries()]
      .filter(([id]) => id !== 'main-sess-1' && !id.startsWith('fork-sess-'))
      .flatMap(([, prompts]) => prompts);
    expect(
      swappedPrompts.some((p) => p.includes('urgent concurrent message while compacting')),
    ).toBe(true);
  });

  test('Coordinator falls back cleanly to Path 2 on fork_unsupported with zero blocking', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const harness = createForkTestRuntime({ forkSupported: false });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: harness.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    const ts = nowMs();
    const threadId = `thread-fork-p2-${ts}`;
    server.db
      .insert(chief)
      .values({ id: 'chief-p2', teamId: server.team.id, userId: server.user.id, createdAt: ts })
      .run();
    server.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-p2',
        teamId: server.team.id,
        userId: server.user.id,
        sessionId: `sess-${threadId}`,
        sessionOpenedAt: ts,
        title: 'Fork Fallback',
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const first = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'warm before fallback',
    });
    expect(first.status).toBe('completed');

    const record = await supervisor.compactThread(threadId, 'idle_pre_ttl');
    expect(record.route).toBe('handoff');
    expect(harness.openedOptions.some((o) => o.fork !== undefined)).toBe(true);
    expect(harness.forkedSessionIds.length).toBe(0);

    const next = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'post-fallback turn',
    });
    expect(next.status).toBe('completed');
    expect(next.assistantText).not.toContain('main-sess-1');
  });

  test('WorkerCompactionEngine prefers Path 1 forkSummarize and falls back to Path 2 on fork_unsupported', async () => {
    const appliedBriefs: string[] = [];
    let path2Calls = 0;
    const enginePath1 = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 400_000,
        contextWindow: 500_000,
        cacheRead: 100_000,
        ttlMs: 3_600_000,
        model: 'claude-sonnet-4-6',
      }),
      buildHandoffInput: async () => ({
        goal: 'Finish feature X',
        tail: 'ran tests',
        diffStat: '1 file',
        rateLimitLine: '',
        fallbackBrief: 'deterministic fallback',
      }),
      forkSummarize: async () => ({ ok: true, summary: 'Forked worker brief summary' }),
      summarize: async () => {
        path2Calls += 1;
        return 'Path 2 summary';
      },
      readIncrementalTurns: () => [
        {
          prompt: 'also check windows parity',
          assistantText: 'checked windows parity',
          completedAt: Date.now(),
        },
      ],
      isIdleForEpoch: () => true,
      applyHandoff: async (input) => {
        appliedBriefs.push(input.brief);
        return true;
      },
    });
    disposables.push(() => enginePath1.dispose());

    enginePath1.onStatus('worker-sess-1', 'warm_idle', 1);
    await vi.waitFor(() => expect(appliedBriefs.length).toBe(1));
    expect(path2Calls).toBe(0);
    expect(appliedBriefs[0]).toContain('Forked worker brief summary');
    expect(appliedBriefs[0]).toContain('also check windows parity');

    const fallbackBriefs: string[] = [];
    let fallbackPath2Calls = 0;
    const enginePath2 = new WorkerCompactionEngine({
      readContext: () => ({
        contextTokens: 400_000,
        contextWindow: 500_000,
        cacheRead: 100_000,
        ttlMs: 3_600_000,
        model: 'claude-sonnet-4-6',
      }),
      buildHandoffInput: async () => ({
        goal: 'Finish feature Y',
        tail: 'ran tests',
        diffStat: '2 files',
        rateLimitLine: '',
        fallbackBrief: 'deterministic fallback Y',
      }),
      forkSummarize: async () => ({
        ok: false,
        code: 'fork_unsupported',
        reason: 'runtime has no fork',
      }),
      summarize: async () => {
        fallbackPath2Calls += 1;
        return 'Path 2 fallback brief';
      },
      readIncrementalTurns: () => [],
      isIdleForEpoch: () => true,
      applyHandoff: async (input) => {
        fallbackBriefs.push(input.brief);
        return true;
      },
    });
    disposables.push(() => enginePath2.dispose());

    enginePath2.onStatus('worker-sess-2', 'warm_idle', 1);
    await vi.waitFor(() => expect(fallbackBriefs.length).toBe(1));
    expect(fallbackPath2Calls).toBe(1);
    expect(fallbackBriefs[0]).toContain('Path 2 fallback brief');
  });

  test('createWorkerForkSummarizer invokes forkOarRuntimeSession and returns fork_unsupported cleanly', async () => {
    const observers = new Set<(record: RawEvent) => void>();
    const disposed: string[] = [];
    const inst: AvailableInstallation = {
      kind: 'available',
      via: 'executable',
      command: '/bin/fake',
      version: '1.0.0',
    };
    const supportedClient: OarRuntimeClient = {
      probeInstallation: async () => inst,
      openSession: async (_i, opts) => {
        expect(opts.fork).toBeDefined();
        expect(opts.resume).toBe('native-worker-1');
        return {
          id: 'forked-worker-1',
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          async prompt() {
            for (const fn of [...observers]) {
              fn({
                kind: 'frame',
                seq: 1,
                receivedAt: nowMs(),
                sessionId: 'forked-worker-1',
                agentPath: [],
                body: {
                  type: 'assistant',
                  native: {},
                  events: [
                    { kind: 'text_delta', text: 'Worker fork summary output' },
                    { kind: 'turn_ended', outcome: { kind: 'completed' } },
                  ],
                },
              });
            }
            return { kind: 'accepted' as const, inputId: 'in-1', seq: 1 };
          },
          async deliver() {
            return {
              landed: 'queued' as const,
              inputId: 'in-d',
              result: { kind: 'accepted' as const, inputId: 'in-d', seq: 1 },
            };
          },
          async abort() {
            return { kind: 'accepted' as const };
          },
          async dispose() {
            disposed.push('forked-worker-1');
          },
        };
      },
    };
    const summarizer = createWorkerForkSummarizer({
      resolveTarget: async () => ({
        client: supportedClient,
        installation: inst,
        sourceSessionId: 'native-worker-1',
        baseOptions: { cwd: '/tmp/w' },
      }),
    });
    const okRes = await summarizer({
      sessionId: 'sess-w1',
      goal: 'Ship PR',
      tail: 'green tests',
      diffStat: '1 file',
      rateLimitLine: '',
    });
    expect(okRes).toEqual({ ok: true, summary: 'Worker fork summary output' });
    expect(disposed).toEqual(['forked-worker-1']);

    const unsupportedClient: OarRuntimeClient = {
      probeInstallation: async () => inst,
      openSession: async () => {
        throw new UnsupportedOptionError('fork', 'not supported');
      },
    };
    const fallbackSummarizer = createWorkerForkSummarizer({
      resolveTarget: async () => ({
        client: unsupportedClient,
        installation: inst,
        sourceSessionId: 'native-worker-2',
        baseOptions: { cwd: '/tmp/w' },
      }),
    });
    const unsupRes = await fallbackSummarizer({
      sessionId: 'sess-w2',
      goal: 'Ship PR',
      tail: 'green tests',
      diffStat: '1 file',
      rateLimitLine: '',
    });
    expect(unsupRes.ok).toBe(false);
    if (!unsupRes.ok) expect(unsupRes.code).toBe('fork_unsupported');
  });
});
