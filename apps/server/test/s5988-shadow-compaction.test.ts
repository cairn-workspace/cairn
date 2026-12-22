import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { ASK_USER_QUESTION_KIND, COMPACTION_ROW_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { shadowCompactionThreshold } from '../src/services/coordinator/shadow-compaction.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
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

function createShadowTestRuntime(opts: {
  readonly contextTokensByTurn?: readonly number[];
  readonly contextWindow?: number;
  readonly flushStarted?: Deferred;
  readonly flushGate?: Deferred;
  readonly failShadowOpen?: boolean;
  readonly failShadowFlush?: boolean;
  readonly overflowOnPrompt?: string;
}) {
  const sessionPrompts = new Map<string, string[]>();
  const disposedSessions: string[] = [];
  let sessionCounter = 0;
  let mainTurnIndex = 0;
  let shadowFlushCalls = 0;
  let overflowFired = false;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id: 'pi',
    manualCompaction: { kind: 'supported', activeTurn: 'reject' },
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessionCounter += 1;
      if (opts.failShadowOpen && sessionCounter > 1) {
        throw new Error('shadow session open failed');
      }
      const sessionId = options.resume ?? `shadow-test-sess-${sessionCounter}`;
      const promptsForSession: string[] = [];
      sessionPrompts.set(sessionId, promptsForSession);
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
          promptsForSession.push(text);
          const isFlush = text.includes(COORDINATOR_MEMORY_FLUSH_PROMPT);
          if (isFlush) {
            shadowFlushCalls += 1;
            opts.flushStarted?.resolve();
            if (opts.flushGate) {
              await opts.flushGate.promise;
            }
            if (opts.failShadowFlush) {
              throw new Error('shadow flush exploded');
            }
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: '<noop/>' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
            return acceptedOutcome(seq);
          }

          if (opts.overflowOnPrompt && text.includes(opts.overflowOnPrompt) && !overflowFired) {
            overflowFired = true;
            queueMicrotask(() => {
              emit([
                {
                  kind: 'turn_ended',
                  outcome: {
                    kind: 'failed',
                    failure: 'input_too_large',
                    reason: 'prompt is too long: 210000 tokens > 200000 maximum',
                  },
                },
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
          const replyText = `reply[${sessionId}]:${text.slice(0, 40)}`;
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: replyText },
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
        async dispose() {
          disposedSessions.push(sessionId);
        },
        async compact() {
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
    },
  };

  return {
    runtime,
    sessionPrompts,
    disposedSessions,
    sessionCount: () => sessionCounter,
    shadowFlushCalls: () => shadowFlushCalls,
  };
}

function seedThread(server: ReturnType<typeof bootServer>, threadId: string, chiefId: string) {
  const ts = nowMs();
  server.db
    .insert(chief)
    .values({
      id: chiefId,
      teamId: server.team.id,
      userId: server.user.id,
      createdAt: ts,
    })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      teamId: server.team.id,
      userId: server.user.id,
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: ts,
      title: threadId,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
}

describe('s5988 double-buffered shadow compaction', () => {
  test('shadowCompactionThreshold triggers in the 65-70% window without exceeding backgroundAt', () => {
    const threshold200k = shadowCompactionThreshold(200_000, 150_000);
    expect(threshold200k).toBeGreaterThanOrEqual(130_000);
    expect(threshold200k).toBeLessThanOrEqual(140_000);
    expect(shadowCompactionThreshold(1_000_000, 367_000)).toBe(367_000);
  });

  test('does not block main user messages during active shadow compaction, replays incremental turns, preserves pending AskUser/todos, and swaps atomically', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    seedThread(server, 'thread-shadow-1', 'chief-shadow-1');

    const ts = nowMs();
    server.db
      .insert(project)
      .values({
        id: 'proj-shadow-1',
        teamId: server.team.id,
        name: 'Shadow Project',
      })
      .run();
    server.db
      .insert(todo)
      .values({
        id: 'todo-shadow-1',
        teamId: server.team.id,
        projectId: 'proj-shadow-1',
        seqNum: 42,
        title: 'Keep shipping shadow compaction',
        phase: 'building',
        phaseAt: ts,
        latestBuildId: 'build-42',
      })
      .run();
    server.db
      .insert(chiefMessage)
      .values({
        id: 'ask-shadow-1',
        threadId: 'thread-shadow-1',
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'q-shadow-1',
          status: 'pending',
          answers: null,
          questions: [
            {
              header: 'Deploy window',
              question: 'Approve canary rollout?',
              options: [
                { label: 'Yes', description: 'Proceed' },
                { label: 'No', description: 'Hold' },
              ],
              multiSelect: false,
            },
          ],
        }),
        createdAt: ts,
      })
      .run();

    const flushStarted = createDeferred();
    const flushGate = createDeferred();
    const scripted = createShadowTestRuntime({
      contextTokensByTurn: [138_000, 139_000, 140_000, 20_000],
      contextWindow: 200_000,
      flushStarted,
      flushGate,
    });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-1',
      kind: 'user',
      prompt: 'initial turn crossing 68% threshold',
      messageId: 'msg-1',
    });
    expect(turn1.status).toBe('completed');

    await flushStarted.promise;
    const stateDuringShadow = supervisor.shadowCompactionState('thread-shadow-1');
    expect(stateDuringShadow?.state).toBe('preparing');
    expect(stateDuringShadow?.processingQueue).toBe(false);

    const turn2 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-1',
      kind: 'user',
      prompt: 'urgent message while shadow compaction is running',
      messageId: 'msg-2',
    });
    expect(turn2.status).toBe('completed');
    expect(turn2.assistantText).toContain('shadow-test-sess-1');

    const turn3 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-1',
      kind: 'user',
      prompt: 'second message during active shadow compaction',
      messageId: 'msg-3',
    });
    expect(turn3.status).toBe('completed');
    expect(turn3.assistantText).toContain('shadow-test-sess-1');

    expect(scripted.shadowFlushCalls()).toBe(1);
    expect(supervisor.shadowCompactionState('thread-shadow-1')?.incrementalTurns).toBe(2);

    flushGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(supervisor.shadowCompactionState('thread-shadow-1')?.state).toBe('idle');
    expect(scripted.disposedSessions).toContain('shadow-test-sess-1');

    const turn4 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-1',
      kind: 'user',
      prompt: 'first turn after atomic shadow swap',
      messageId: 'msg-4',
    });
    expect(turn4.status).toBe('completed');
    expect(turn4.assistantText).not.toContain('shadow-test-sess-1');

    const swappedSessionPrompts = [...scripted.sessionPrompts.entries()]
      .filter(([id]) => id !== 'shadow-test-sess-1')
      .flatMap(([, prompts]) => prompts);
    const postSwapPrompt = swappedSessionPrompts.find((p) =>
      p.includes('first turn after atomic shadow swap'),
    );
    expect(postSwapPrompt).toBeDefined();
    expect(postSwapPrompt).toContain('urgent message while shadow compaction is running');
    expect(postSwapPrompt).toContain('second message during active shadow compaction');
    expect(postSwapPrompt).toContain('Keep shipping shadow compaction');
    expect(postSwapPrompt).toContain('Approve canary rollout?');

    const markers = server.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, 'thread-shadow-1'))
      .all()
      .filter((m) => String(m.content).includes(COMPACTION_ROW_KIND));
    expect(markers.length).toBeGreaterThanOrEqual(1);
  });

  test('silently aborts and warns on shadow compaction timeout without blocking or mutating main session', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    seedThread(server, 'thread-shadow-timeout', 'chief-shadow-timeout');

    const warnings: Array<{ obj: unknown; msg: string }> = [];
    const neverResolvingGate = createDeferred();
    const scripted = createShadowTestRuntime({
      contextTokensByTurn: [138_000, 120_000],
      contextWindow: 200_000,
      flushGate: neverResolvingGate,
    });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
      shadowCompactionTimeoutMs: 40,
      logger: {
        warn(obj: unknown, msg?: string) {
          warnings.push({ obj, msg: msg ?? '' });
        },
      },
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-timeout',
      kind: 'user',
      prompt: 'trigger timeout shadow compaction',
      messageId: 'msg-to-1',
    });
    expect(turn1.status).toBe('completed');

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(supervisor.shadowCompactionState('thread-shadow-timeout')?.state).toBe('idle');
    expect(warnings.length).toBeGreaterThanOrEqual(1);

    const turn2 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-timeout',
      kind: 'user',
      prompt: 'main session still alive after shadow timeout',
      messageId: 'msg-to-2',
    });
    expect(turn2.status).toBe('completed');
    expect(turn2.assistantText).toContain('shadow-test-sess-1');
  });

  test('retains context_overflow hard fallback even when shadow compaction is in flight', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    seedThread(server, 'thread-shadow-overflow', 'chief-shadow-overflow');

    const flushStarted = createDeferred();
    const flushGate = createDeferred();
    const scripted = createShadowTestRuntime({
      contextTokensByTurn: [138_000, 10_000],
      contextWindow: 200_000,
      flushStarted,
      flushGate,
      overflowOnPrompt: 'giant overflow payload',
    });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-overflow',
      kind: 'user',
      prompt: 'cross threshold first',
      messageId: 'msg-ov-1',
    });
    await flushStarted.promise;
    expect(supervisor.shadowCompactionState('thread-shadow-overflow')?.state).toBe('preparing');

    const overflowTurn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId: 'thread-shadow-overflow',
      kind: 'user',
      prompt: 'giant overflow payload',
      messageId: 'msg-ov-2',
    });
    expect(overflowTurn.status).toBe('completed');
    expect(supervisor.shadowCompactionState('thread-shadow-overflow')?.state).toBe('idle');
    const report = supervisor.harnessReport('thread-shadow-overflow');
    expect(report?.compactions.some((c) => c.trigger === 'context_overflow')).toBe(true);
    flushGate.resolve();
  });
});
