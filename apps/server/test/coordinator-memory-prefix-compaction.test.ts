import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { abortShadowCompactionSlot } from '../src/services/coordinator/shadow-compaction.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import {
  clearSessionMemoryPrefix,
  freezeSessionMemoryPrefix,
  markSessionMemoryDelivered,
  promoteSessionMemoryPrefix,
  resetSessionMemoryDelivered,
  resolveSessionMemoryPrompt,
} from '../src/services/memory/memory-prefix-cache.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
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

function seedThread(server: TestServer, threadId: string, chiefId: string): void {
  const ts = nowMs();
  server.db
    .insert(chief)
    .values({
      id: chiefId,
      teamId: server.team.id,
      userId: server.user.id,
      createdAt: ts,
    })
    .onConflictDoNothing()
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

function createTestRuntime(opts: {
  readonly contextTokensByTurn?: readonly number[];
  readonly contextWindow?: number;
  readonly flushStarted?: Deferred;
  readonly flushGate?: Deferred;
  readonly failShadowOpenAfter?: number;
  readonly failShadowOpenError?: string;
  readonly overflowOnPrompt?: string;
}) {
  const openedSessions: Array<{ sessionId: string; appendSystemPrompt?: string }> = [];
  const sessionPrompts = new Map<string, string[]>();
  const disposedSessions: string[] = [];
  let sessionCounter = 0;
  let mainTurnIndex = 0;
  let compactCalls = 0;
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
      if (opts.failShadowOpenAfter !== undefined && sessionCounter > opts.failShadowOpenAfter) {
        throw new Error(opts.failShadowOpenError ?? 'shadow session open failed');
      }
      const sessionId = options.resume ?? `mem-compact-sess-${sessionCounter}`;
      openedSessions.push({
        sessionId,
        ...(options.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: options.appendSystemPrompt }
          : {}),
      });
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
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: `reply[${sessionId}]` },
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
          compactCalls += 1;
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
    openedSessions,
    sessionPrompts,
    disposedSessions,
    compactCalls: () => compactCalls,
  };
}

describe('coordinator memory-prefix-cache consistency across compaction', () => {
  test('aborted/failed shadow compaction leaves live thread undelivered [Memory update] delta intact', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-shadow-abort-mem';
    seedThread(server, threadId, 'chief-shadow-abort-mem');

    const memDeps = { dataDir: server.dataDir, db: server.db };
    const scope = { teamId: server.team.id, projectId: null };
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V1 initial',
      actor: 'owner',
    });

    const flushStarted = createDeferred();
    const flushGate = createDeferred();
    const scripted = createTestRuntime({
      contextTokensByTurn: [138_000, 120_000, 120_000],
      contextWindow: 200_000,
      flushStarted,
      flushGate,
      // Session 1 = live, Session 2 = shadow flush, Session 3 = shadow prewarm (fail here after freezeMemoryPrefix!)
      failShadowOpenAfter: 2,
      failShadowOpenError: 'shadow prewarm open exploded',
    });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1 crosses shadow threshold',
      messageId: 'm1',
    });
    expect(turn1.status).toBe('completed');
    await flushStarted.promise;

    // Update memory while shadow compaction is warming up; do not deliver yet.
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V2 UNDELIVERED_DELTA',
      actor: 'owner',
    });

    // Release flush so shadow compaction calls freezeMemoryPrefix and then fails opening shadow session.
    flushGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(supervisor.shadowCompactionState(threadId)?.state).toBe('idle');

    // Live session MUST still receive the undelivered [Memory update] delta for V2.
    const turn2 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2 after shadow open failure',
      messageId: 'm2',
    });
    expect(turn2.status).toBe('completed');
    expect(turn2.assistantText).toContain('mem-compact-sess-1');

    const livePrompts = scripted.sessionPrompts.get('mem-compact-sess-1') ?? [];
    expect(livePrompts[1]).toContain('Memory update');
    expect(livePrompts[1]).toContain('Memory rule V2 UNDELIVERED_DELTA');
  });

  test('shadow compaction isolates warmup snapshot and atomically promotes it on swap commit', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-shadow-promote-mem';
    seedThread(server, threadId, 'chief-shadow-promote-mem');

    const memDeps = { dataDir: server.dataDir, db: server.db };
    const scope = { teamId: server.team.id, projectId: null };
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V1 initial',
      actor: 'owner',
    });

    const flushStarted = createDeferred();
    const flushGate = createDeferred();
    let shadowPrewarmEntered = false;
    const prewarmOpened = createDeferred();
    const prewarmGate = createDeferred();
    const baseScripted = createTestRuntime({
      contextTokensByTurn: [138_000, 120_000, 20_000, 20_000],
      contextWindow: 200_000,
      flushStarted,
      flushGate,
    });
    let sessionCount = 0;
    const wrappedRuntime: Runtime = {
      ...baseScripted.runtime,
      async session(inst, options) {
        sessionCount += 1;
        const sess = await baseScripted.runtime.session(inst, options);
        if (sessionCount === 3) {
          shadowPrewarmEntered = true;
          prewarmOpened.resolve();
          await prewarmGate.promise;
        }
        return sess;
      },
    };

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: wrappedRuntime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1 triggers shadow compaction',
      messageId: 'mp1',
    });
    await flushStarted.promise;

    // Write V2 before shadow freezes its snapshot.
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V2 SHADOW_FROZEN',
      actor: 'owner',
    });

    flushGate.resolve();
    await prewarmOpened.promise;
    expect(shadowPrewarmEntered).toBe(true);

    // Mid-warmup turn AFTER shadow froze V2 but BEFORE swap commits MUST still deliver V2 to the live session.
    const midWarmupTurn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'mid-warmup turn while shadow is opening',
      messageId: 'mp-mid',
    });
    expect(midWarmupTurn.status).toBe('completed');
    expect(midWarmupTurn.assistantText).toContain('mem-compact-sess-1');
    const livePrompts = baseScripted.sessionPrompts.get('mem-compact-sess-1') ?? [];
    const midPrompt = livePrompts.find((p) =>
      p.includes('mid-warmup turn while shadow is opening'),
    );
    expect(midPrompt).toContain('Memory update');
    expect(midPrompt).toContain('Memory rule V2 SHADOW_FROZEN');

    // Allow shadow prewarm to finish and swap atomically.
    prewarmGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(supervisor.shadowCompactionState(threadId)?.state).toBe('idle');
    expect(baseScripted.disposedSessions).toContain('mem-compact-sess-1');

    // Shadow session opened with V2 in its appendSystemPrompt.
    const shadowSessionMeta = baseScripted.openedSessions[2];
    expect(shadowSessionMeta?.appendSystemPrompt).toContain('Memory rule V2 SHADOW_FROZEN');

    // First post-swap turn with unchanged V2 should NOT redundantly re-send V2 as a [Memory update].
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'post-swap turn unchanged v2',
      messageId: 'mp2',
    });
    const shadowPrompts = baseScripted.sessionPrompts.get(shadowSessionMeta!.sessionId) ?? [];
    expect(shadowPrompts[0]).not.toContain('Memory rule V2 SHADOW_FROZEN');

    // Write V3 after swap: promoted snapshot tracks V2, so V3 MUST be delivered as a [Memory update].
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V3 POST_SWAP',
      actor: 'owner',
    });
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'post-swap turn with v3',
      messageId: 'mp3',
    });
    expect(shadowPrompts[1]).toContain('Memory update');
    expect(shadowPrompts[1]).toContain('Memory rule V3 POST_SWAP');
  });

  test('compactIdleThread native compaction re-delivers updated memory on the next turn without re-sending unchanged open-time memory', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-native-idle-mem';
    seedThread(server, threadId, 'chief-native-idle-mem');

    const memDeps = { dataDir: server.dataDir, db: server.db };
    const scope = { teamId: server.team.id, projectId: null };
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V1 initial',
      actor: 'owner',
    });

    const scripted = createTestRuntime({
      contextTokensByTurn: [20_000, 20_000, 20_000, 20_000],
      contextWindow: 200_000,
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    // Turn 1: open with V1.
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'ni1',
    });

    // Update memory to V2 -> Turn 2 receives delta.
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V2 UPDATED',
      actor: 'owner',
    });
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2',
      messageId: 'ni2',
    });
    const prompts = scripted.sessionPrompts.get('mem-compact-sess-1') ?? [];
    expect(prompts[1]).toContain('Memory rule V2 UPDATED');

    // Turn 3 (unchanged V2): NOT re-sent before compaction.
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 3',
      messageId: 'ni3',
    });
    expect(prompts[2]).not.toContain('Memory rule V2 UPDATED');

    // Native compaction succeeds -> earlier [Memory update] turn was summarized away.
    const record = await supervisor.compactThread(threadId, 'context_threshold');
    expect(record.route).toBe('native');
    expect(scripted.compactCalls()).toBe(1);

    // Turn 4: V2 MUST be cleanly re-delivered as a [Memory update].
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 4 after native idle compact',
      messageId: 'ni4',
    });
    const postCompactPrompt = prompts.find((p) => p.includes('turn 4 after native idle compact'));
    expect(postCompactPrompt).toContain('Memory update');
    expect(postCompactPrompt).toContain('Memory rule V2 UPDATED');
  });

  test('compactIdleThread native compaction does not spuriously re-deliver unchanged open-time memory', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-native-idle-unchanged';
    seedThread(server, threadId, 'chief-native-idle-unchanged');

    const memDeps = { dataDir: server.dataDir, db: server.db };
    const scope = { teamId: server.team.id, projectId: null };
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V1 unchanged',
      actor: 'owner',
    });

    const scripted = createTestRuntime({
      contextTokensByTurn: [20_000, 20_000],
      contextWindow: 200_000,
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'niu1',
    });
    const record = await supervisor.compactThread(threadId, 'context_threshold');
    expect(record.route).toBe('native');

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2 after native compact',
      messageId: 'niu2',
    });
    const prompts = scripted.sessionPrompts.get('mem-compact-sess-1') ?? [];
    const postCompactPrompt = prompts.find((p) => p.includes('turn 2 after native compact'));
    expect(postCompactPrompt).not.toContain('Memory update');
  });

  test('compactAfterOverflow native compaction re-delivers updated memory on the next turn', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-native-overflow-mem';
    seedThread(server, threadId, 'chief-native-overflow-mem');

    const memDeps = { dataDir: server.dataDir, db: server.db };
    const scope = { teamId: server.team.id, projectId: null };
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V1 initial',
      actor: 'owner',
    });

    const scripted = createTestRuntime({
      contextTokensByTurn: [20_000, 20_000, 20_000, 20_000],
      contextWindow: 200_000,
      overflowOnPrompt: 'trigger-native-overflow',
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    // Turn 1: open with V1.
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'no1',
    });

    // Update memory to V2 -> Turn 2 delivers delta.
    writeMemoryDocumentAtomic(memDeps, {
      scope,
      relPath: 'MEMORY.md',
      content: 'Memory rule V2 OVERFLOW_REDELIVER',
      actor: 'owner',
    });
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2',
      messageId: 'no2',
    });

    // Turn 3 hits context overflow and recovers via native compaction.
    const overflowTurn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'trigger-native-overflow',
      messageId: 'no3',
    });
    expect(overflowTurn.status).toBe('completed');
    expect(scripted.compactCalls()).toBe(1);
    const report = supervisor.harnessReport(threadId);
    expect(
      report?.compactions.some((c) => c.route === 'native' && c.trigger === 'context_overflow'),
    ).toBe(true);

    // Turn 4: V2 MUST be cleanly re-delivered as a [Memory update].
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 4 after overflow native compact',
      messageId: 'no4',
    });
    const prompts = scripted.sessionPrompts.get('mem-compact-sess-1') ?? [];
    const postOverflowPrompt = prompts.find((p) =>
      p.includes('turn 4 after overflow native compact'),
    );
    expect(postOverflowPrompt).toContain('Memory update');
    expect(postOverflowPrompt).toContain('Memory rule V2 OVERFLOW_REDELIVER');
  });

  test('promoteSessionMemoryPrefix, resetSessionMemoryDelivered, and abortShadowCompactionSlot preserve cache invariants', () => {
    const scope = {};
    const liveKey = 'thread-live';
    const shadowKey = 'thread-live:shadow:1';

    freezeSessionMemoryPrefix(liveKey, [{ title: 'Team Memory', content: 'v1' }], 1, scope);
    expect(promoteSessionMemoryPrefix('missing-shadow', liveKey, scope)).toBe(false);
    expect(
      resolveSessionMemoryPrompt(liveKey, [{ title: 'Team Memory', content: 'v1' }], 2, scope)
        .prefixEntries,
    ).toEqual([{ title: 'Team Memory', content: 'v1' }]);

    // Update live delivered state, then reset back to frozen prefix (native compaction behavior).
    markSessionMemoryDelivered(liveKey, [{ title: 'Team Memory', content: 'v2' }], scope);
    expect(
      resolveSessionMemoryPrompt(liveKey, [{ title: 'Team Memory', content: 'v2' }], 3, scope)
        .tailEntries,
    ).toEqual([]);
    resetSessionMemoryDelivered(liveKey, scope);
    expect(
      resolveSessionMemoryPrompt(liveKey, [{ title: 'Team Memory', content: 'v2' }], 4, scope)
        .tailEntries,
    ).toEqual([{ title: 'Team Memory', content: 'v2' }]);
    // Deleted open-time entry is also re-reported after reset.
    expect(resolveSessionMemoryPrompt(liveKey, [], 5, scope).tailEntries).toEqual([
      { title: 'Team Memory', content: '' },
    ]);

    // Shadow promotion atomically replaces live snapshot and removes shadow key.
    freezeSessionMemoryPrefix(shadowKey, [{ title: 'Team Memory', content: 'v2' }], 6, scope);
    expect(promoteSessionMemoryPrefix(shadowKey, liveKey, scope)).toBe(true);
    expect(promoteSessionMemoryPrefix(shadowKey, liveKey, scope)).toBe(false);
    const afterPromote = resolveSessionMemoryPrompt(
      liveKey,
      [{ title: 'Team Memory', content: 'v2' }],
      7,
      scope,
    );
    expect(afterPromote.prefixEntries).toEqual([{ title: 'Team Memory', content: 'v2' }]);
    expect(afterPromote.tailEntries).toEqual([]);

    // abortShadowCompactionSlot invokes onDiscard when discarding a ready slot.
    let discarded = false;
    let disposed = false;
    abortShadowCompactionSlot(
      {
        state: 'ready',
        trigger: 'context_threshold',
        startedAt: 8,
        incrementalTurns: [],
        abortController: new AbortController(),
        promise: Promise.resolve(),
        prepared: {
          live: { id: 'shadow-live' },
          pendingSystemPreamble: null,
          credentialFingerprint: 'fp',
          flush: 'done',
          route: 'handoff',
          memoryPrefixKey: shadowKey,
          onDiscard: () => {
            discarded = true;
            clearSessionMemoryPrefix(shadowKey, scope);
          },
        },
      },
      async () => {
        disposed = true;
      },
    );
    expect(discarded).toBe(true);
    expect(disposed).toBe(true);
    clearSessionMemoryPrefix(liveKey, scope);
  });
});
