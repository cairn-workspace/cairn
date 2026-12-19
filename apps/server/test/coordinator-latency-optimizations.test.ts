import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  type ControlOutcome,
  type InstallationSnapshot,
  type RawEvent,
  type Runtime,
  type Session,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  mcpConnector,
  provider as providerTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import {
  COORDINATOR_MEMORY_FLUSH_PROMPT,
  OarCoordinatorSupervisor,
} from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  enqueueChiefStep,
  sendChiefMessage,
  sendChiefMessageFromComposer,
  wakeProvenance,
} from '../src/services/coordinator/service.js';
import { newMcpOAuthState } from '../src/services/integrations/mcp-servers.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { insertConnector } from './fake-mcp-connector.js';
import { bootServer, req, seedRoute, type TestServer } from './helpers.js';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

function seedMainThread(
  s: TestServer,
  threadId: string,
  opts: { updatedAt?: number } = {},
): string {
  const createdAt = nowMs();
  const updatedAt = opts.updatedAt ?? createdAt;
  const chiefRow = ensureChief(s.svc, s.team.id);
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Latency Test Thread',
      createdAt,
      updatedAt,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .onConflictDoNothing()
    .run();
  return threadId;
}

function seedCustomProviderAndRoute(
  s: TestServer,
  opts: { thinkingLevel?: string | null; keySuffix?: string } = {},
): void {
  const createdAt = nowMs();
  s.db
    .insert(providerTable)
    .values({
      id: `provider-${opts.keySuffix ?? 'latency'}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt,
      updatedAt: createdAt,
    })
    .run();
  seedRoute(s, 'coordinator', {
    provider: 'stub-gw',
    modelId: 'stub-model',
    thinkingLevel: opts.thinkingLevel ?? null,
  });
}

function makeSupervisor(
  s: TestServer,
  runtime: Runtime,
  streamsDir = join(s.dataDir, 'streams'),
): OarCoordinatorSupervisor {
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store: new OarStreamStore({ db: s.db, streamsDir }),
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    convHub: s.convHub,
    hub: s.hub,
    registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
  });
  disposables.push(() => supervisor.disposeAll());
  return supervisor;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type AssistantFrameEvent = Extract<RawEvent, { kind: 'frame' }>['body']['events'][number];
type SessionRequestBody = Extract<RawEvent, { kind: 'request' }>['body'];
type SessionDeliverResult = Awaited<ReturnType<Session['deliver']>>;
type SessionCompactionOutcome = Awaited<ReturnType<NonNullable<Session['compact']>>>;

function createFakeCoordinatorSession(opts: {
  id: string;
  onPrompt: (input: string, emit: (events: readonly AssistantFrameEvent[]) => void) => void;
  onDeliver?: (text: string) => void;
  deliverInputId?: string;
  onCompact?: () => void;
  onDispose?: () => void;
  onReady?: (emit: (events: readonly AssistantFrameEvent[]) => void) => void;
}): Session {
  const observers = new Set<(record: RawEvent) => void>();
  let seq = 0;
  const emit = (events: readonly AssistantFrameEvent[]) => {
    const frame: RawEvent = {
      kind: 'frame',
      seq: seq++,
      receivedAt: Date.now(),
      sessionId: opts.id,
      agentPath: [],
      body: { type: 'assistant', native: {}, events: [...events] },
    };
    for (const observer of observers) observer(frame);
  };
  const accepted = (prefix: string, body: SessionRequestBody): ControlOutcome => {
    const reqSeq = seq++;
    const requestId = `${prefix}-${reqSeq}`;
    return {
      kind: 'accepted',
      seq: reqSeq,
      requestId,
      request: {
        kind: 'request',
        seq: reqSeq,
        receivedAt: Date.now(),
        sessionId: opts.id,
        agentPath: [],
        id: requestId,
        direction: 'toRuntime',
        body,
      },
      response: {
        kind: 'response',
        seq: seq++,
        receivedAt: Date.now(),
        sessionId: opts.id,
        agentPath: [],
        requestId,
        body: { kind: 'accepted' },
      },
    };
  };
  opts.onReady?.(emit);
  const fakeSession: Pick<
    Session,
    'id' | 'rawEvents' | 'prompt' | 'deliver' | 'abort' | 'dispose'
  > &
    Pick<Partial<Session>, 'compact'> = {
    id: opts.id,
    rawEvents(observer) {
      observers.add(observer);
      return () => observers.delete(observer);
    },
    async prompt(input) {
      opts.onPrompt(input, emit);
      return accepted('p', { kind: 'prompt', input });
    },
    async deliver(input): Promise<SessionDeliverResult> {
      opts.onDeliver?.(input);
      return {
        landed: 'queued',
        inputId: opts.deliverInputId ?? 'x',
        result: accepted('d', { kind: 'queue', input }),
      };
    },
    async abort() {
      return accepted('a', { kind: 'abort' });
    },
    ...(opts.onCompact !== undefined
      ? {
          async compact(): Promise<SessionCompactionOutcome> {
            opts.onCompact?.();
            const ctrl = accepted('c', { kind: 'compact' });
            return {
              kind: 'completed',
              request: ctrl.request,
              response: ctrl.response,
              frame: {
                kind: 'frame',
                seq: seq++,
                receivedAt: Date.now(),
                sessionId: opts.id,
                agentPath: [],
                body: { type: 'assistant', native: {}, events: [] },
              },
            };
          },
        }
      : {}),
    async dispose() {
      opts.onDispose?.();
    },
  };
  return fakeSession as Session;
}

describe('coordinator latency optimizations', () => {
  test('runStep does not block prompt dispatch while slow HTTP MCP connector hydration runs in background', async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let fetchCalls = 0;
    const delayedMcpFetch: typeof fetch = async () => {
      fetchCalls += 1;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 350);
        timers.push(timer);
      });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const s = bootServer({ authToken: null, mcpFetch: delayedMcpFetch });
    disposables.push(() => {
      for (const timer of timers) clearTimeout(timer);
      s.dispose();
    });

    const threadId = seedMainThread(s, 'chief-thread-nonblocking-hydrate');
    seedCustomProviderAndRoute(s, { keySuffix: 'hydrate' });

    const ts = nowMs();
    s.db
      .insert(mcpConnector)
      .values({
        id: 'conn-slow-hydrate',
        teamId: s.team.id,
        slug: 'slow-conn',
        label: 'Slow Connector',
        transport: 'http',
        url: 'https://93.184.216.34/mcp',
        scope: 'global',
        enabled: true,
        origin: 'cairn',
        headerNames: [],
        authKind: 'none',
        status: 'connected',
        toolCount: null,
        toolsJson: null,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    let promptStartedAt: number | null = null;
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session(_installation: AvailableInstallation, _options: SessionOptions) {
        return createFakeCoordinatorSession({
          id: 'native-hydrate-1',
          onPrompt: (_input, emit) => {
            promptStartedAt = Date.now();
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: 'immediate reply' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
          },
        });
      },
    };

    const dir = makeTestTempDir('coord-hydrate-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
        mcpFetch: delayedMcpFetch,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    const turnQueuedAt = Date.now();
    sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'hello fast turn' },
    );

    await coordinator.idle();
    expect(promptStartedAt).not.toBeNull();
    expect((promptStartedAt ?? turnQueuedAt + 9_999) - turnQueuedAt).toBeLessThan(200);
    await waitUntil(() => fetchCalls > 0);
    expect(fetchCalls).toBeGreaterThan(0);
  });

  test('schedules context-threshold compaction in the background after turn completion without blocking next user turn', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-bg-compact');

    const prompts: string[] = [];
    let compactCalls = 0;
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session() {
        return createFakeCoordinatorSession({
          id: 'native-bg-compact-1',
          onPrompt: (input, emit) => {
            prompts.push(input);
            queueMicrotask(() => {
              const isFlush = input.includes(COORDINATOR_MEMORY_FLUSH_PROMPT);
              const events: AssistantFrameEvent[] =
                prompts.length === 1
                  ? [
                      {
                        kind: 'usage',
                        usage: {
                          tokens: { input: 160_000, output: 50 },
                          context: { tokens: 160_000, contextWindow: 200_000, percent: 80 },
                        },
                      },
                      { kind: 'text_delta', text: 'first turn reply' },
                      { kind: 'turn_ended', outcome: { kind: 'completed' } },
                    ]
                  : isFlush
                    ? [
                        {
                          kind: 'usage',
                          usage: {
                            tokens: { input: 165_000, output: 30 },
                            context: { tokens: 165_000, contextWindow: 200_000, percent: 82.5 },
                          },
                        },
                        { kind: 'text_delta', text: '<noop/>' },
                        { kind: 'turn_ended', outcome: { kind: 'completed' } },
                      ]
                    : [
                        { kind: 'text_delta', text: 'clean reply' },
                        { kind: 'turn_ended', outcome: { kind: 'completed' } },
                      ];
              emit(events);
            });
          },
          onCompact: () => {
            compactCalls += 1;
          },
        });
      },
    };

    const supervisor = makeSupervisor(s, runtime);

    const turn1 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1 triggers threshold',
      messageId: 'step-compact-1',
    });
    expect(turn1.status).toBe('completed');

    await waitUntil(() => compactCalls >= 1);
    expect(compactCalls).toBe(1);
    expect(prompts.some((p) => p.includes(COORDINATOR_MEMORY_FLUSH_PROMPT))).toBe(true);

    const turn2 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2 runs immediately',
      messageId: 'step-compact-2',
    });
    expect(turn2.status).toBe('completed');
    expect(compactCalls).toBe(1);
    expect(prompts[prompts.length - 1]).toContain('turn 2 runs immediately');
  });

  test('plumbs thinkingLevel as effort through startup launch, cold reopen, and unsupported-effort fallback', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-effort-launch');
    seedCustomProviderAndRoute(s, { thinkingLevel: 'low', keySuffix: 'effort' });

    const launchedOptions: SessionOptions[] = [];
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const launchRuntime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session(_installation: AvailableInstallation, options: SessionOptions) {
        launchedOptions.push(options);
        return createFakeCoordinatorSession({
          id: `native-effort-${launchedOptions.length}`,
          onPrompt: (_input, emit) => {
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: 'effort ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
          },
        });
      },
    };

    const dir = makeTestTempDir('coord-effort-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: launchRuntime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'launch with low thinking' },
    );
    await coordinator.idle();
    expect(launchedOptions[0]?.effort).toBe('low');

    const reopenResult = await coordinator.supervisor.switchModelOrEffort(threadId, {
      effort: 'high',
    });
    expect(reopenResult.mode).toBe('cold_reopen');
    expect(launchedOptions[1]?.effort).toBe('high');

    seedRoute(s, 'coordinator', {
      provider: 'stub-gw',
      modelId: 'stub-model',
      thinkingLevel: null,
    });
    sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'turn with thinking level cleared' },
    );
    await coordinator.idle();
    expect(launchedOptions).toHaveLength(3);
    expect(launchedOptions[2]?.effort).toBeUndefined();

    const fallbackThreadId = seedMainThread(s, 'chief-thread-effort-fallback');
    const fallbackOarThreadId = seedMainThread(s, 'chief-thread-effort-fallback-oar');
    const fallbackOpened: SessionOptions[] = [];
    let fallbackSessionSeq = 0;
    const fallbackRuntime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session(_installation: AvailableInstallation, options: SessionOptions) {
        fallbackOpened.push(options);
        if (options.effort === 'high') {
          throw new Error(
            'pi runs thinking level medium for fake/model although high was requested',
          );
        }
        if (options.effort === 'medium') {
          throw new UnsupportedOptionError(
            'effort',
            'claude applies effort high although medium was requested',
          );
        }
        fallbackSessionSeq += 1;
        return createFakeCoordinatorSession({
          id: `native-fallback-${fallbackSessionSeq}`,
          onPrompt: (_input, emit) => {
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: 'fallback reply' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
          },
        });
      },
    };
    const fallbackStreamsDir = join(s.dataDir, 'streams-fallback');
    const fallbackSupervisor = makeSupervisor(s, fallbackRuntime, fallbackStreamsDir);

    const fallbackResult = await fallbackSupervisor.runTurn({
      teamId: s.team.id,
      threadId: fallbackThreadId,
      kind: 'user',
      prompt: 'fallback test',
      messageId: 'step-effort-fallback',
      effort: 'high',
    });
    expect(fallbackResult.status).toBe('completed');

    const fallbackOarResult = await fallbackSupervisor.runTurn({
      teamId: s.team.id,
      threadId: fallbackOarThreadId,
      kind: 'user',
      prompt: 'fallback oar error test',
      messageId: 'step-effort-fallback-oar',
      effort: 'medium',
    });
    expect(fallbackOarResult.status).toBe('completed');
    expect(fallbackOpened.map((o) => o.effort)).toEqual(['high', undefined, 'medium', undefined]);

    const streamFiles = readdirSync(fallbackStreamsDir).filter((f) => f.endsWith('.jsonl'));
    const combinedJsonl = streamFiles
      .map((f) => readFileSync(join(fallbackStreamsDir, f), 'utf8'))
      .join('\n');
    expect(combinedJsonl.match(/session_option_unsupported/g)).toHaveLength(2);
  });

  test('owner steer interrupts silent unseen wake turn, unsuppresses live stream, and persists assistant reply', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-steer-unsuppress');
    seedCustomProviderAndRoute(s, { keySuffix: 'steer' });

    const convEvents: Array<Record<string, unknown>> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          convEvents.push(payload as Record<string, unknown>);
          return Promise.resolve();
        },
      }),
    );

    const deliverCalls: string[] = [];
    let emitFrame: ((events: readonly AssistantFrameEvent[]) => void) | null = null;
    let promptStarted = false;
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session() {
        return createFakeCoordinatorSession({
          id: 'native-steer-1',
          deliverInputId: 'steer-1',
          onReady: (emit) => {
            emitFrame = emit;
          },
          onPrompt: () => {
            promptStarted = true;
          },
          onDeliver: (text) => {
            deliverCalls.push(text);
          },
        });
      },
    };

    const dir = makeTestTempDir('coord-steer-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    enqueueChiefStep(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      threadId,
      {
        prompt: 'Background watch check',
        ownerMessageIds: [],
        trigger: 'wake',
        provenance: wakeProvenance('watch-1'),
      },
    );

    await waitUntil(() => promptStarted && emitFrame !== null);
    emitFrame!([{ kind: 'text_delta', text: 'internal wake note' }]);

    sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: '主人追问一下结果', clientMessageId: 'owner-steer-msg-1' },
    );

    await waitUntil(() => deliverCalls.length === 1);
    emitFrame!([
      { kind: 'reasoning', content: { kind: 'text', text: 'thinking after steer' } },
      { kind: 'text_delta', text: 'Reply visible to owner' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);

    await coordinator.idle();

    const streamedText = convEvents
      .filter((e) => e.type === 'text_delta')
      .map((e) => String(e.text ?? ''))
      .join('');
    const streamedThinking = convEvents
      .filter((e) => e.type === 'thinking_delta')
      .map((e) => String(e.text ?? ''))
      .join('');
    expect(streamedThinking).toContain('thinking after steer');
    expect(streamedText).toContain('Reply visible to owner');
    expect(streamedText).not.toContain('internal wake note');

    const persistedAssistant = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((m) => m.role === 'assistant');
    expect(JSON.stringify(persistedAssistant)).toContain('Reply visible to owner');
  });

  test('the final reply event says the run is settled, and the thread has no active run by then', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-final-settles-run');
    seedCustomProviderAndRoute(s, { keySuffix: 'final-settles' });

    const messageEvents: Array<{ id: string; runSettled: unknown; activeRun: unknown }> = [];
    disposables.push(
      s.convHub.subscribe(threadId, {
        nextSeq: () => 1,
        send: (payload: object) => {
          const ev = payload as {
            type?: string;
            message?: { id: string; role: string };
            runSettled?: unknown;
          };
          if (ev.type === 'message' && ev.message?.role !== 'user') {
            messageEvents.push({
              id: ev.message?.id ?? '',
              runSettled: ev.runSettled,
              activeRun: s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get()
                ?.activeRun,
            });
          }
          return Promise.resolve();
        },
      }),
    );

    let emitFrame: ((events: readonly AssistantFrameEvent[]) => void) | null = null;
    let promptStarted = false;
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session() {
        return createFakeCoordinatorSession({
          id: 'native-final-settles-1',
          deliverInputId: 'unused',
          onReady: (emit) => {
            emitFrame = emit;
          },
          onPrompt: () => {
            promptStarted = true;
          },
          onDeliver: () => {},
        });
      },
    };

    const dir = makeTestTempDir('coord-final-settles-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: '你好', clientMessageId: 'owner-final-settles-1' },
    );
    await waitUntil(() => promptStarted && emitFrame !== null);
    emitFrame!([
      { kind: 'text_delta', text: '最终回复' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    await coordinator.idle();

    const final = messageEvents.find(
      (e) => e.id.startsWith('chief-msg-') && !/-seg-|-steer-/.test(e.id),
    );
    expect(final).toBeDefined();
    expect(final?.activeRun ?? null).toBeNull();
    expect(final?.runSettled).toBe(true);
  });

  test('refreshes changed MCP tools live without reopening a runtime with mcpToolsListChanged full', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-live-mcp-refresh');

    const openedOptions: SessionOptions[] = [];
    const prompts: string[] = [];
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      mcpToolsListChanged: 'full',
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session(_installation: AvailableInstallation, options: SessionOptions) {
        openedOptions.push(options);
        return createFakeCoordinatorSession({
          id: `native-live-tools-${openedOptions.length}`,
          onPrompt: (input, emit) => {
            prompts.push(input);
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
          },
        });
      },
    };

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store: new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') }),
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      connectorBroker: {
        deps: {
          db: s.db,
          mcp: {
            db: s.db,
            box: s.secretBox,
            mcpConfigPath: join(s.reposDir, 'absent-mcp.json'),
            fetch: globalThis.fetch,
            oauthFetch: globalThis.fetch,
            oauthState: newMcpOAuthState(),
          },
          reposDir: s.reposDir,
          hub: s.hub,
          convHub: s.convHub,
          user: s.user,
        },
      },
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'step-tools-1',
    });
    expect(openedOptions).toHaveLength(1);

    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'Read issue',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'push_files',
          description: 'Write files',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false },
        },
      ],
    });

    await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2',
      messageId: 'step-tools-2',
    });
    expect(openedOptions).toHaveLength(1);
    expect(prompts[1]).toContain('connector_github__get_issue');
    expect(prompts[1]).not.toContain('connector_github__push_files');
  });

  test('deduplicates concurrent prewarm and turn open and honors prewarmMainThreads on startup', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const singleFlightThread = seedMainThread(s, 'chief-thread-singleflight');

    let openedCount = 0;
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session() {
        await new Promise((resolve) => setTimeout(resolve, 40));
        openedCount += 1;
        return createFakeCoordinatorSession({
          id: `native-prewarm-${openedCount}`,
          onPrompt: (_input, emit) => {
            queueMicrotask(() => {
              emit([
                { kind: 'text_delta', text: 'warmed reply' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            });
          },
        });
      },
    };

    const supervisor = makeSupervisor(s, runtime);

    const prewarmPromise = supervisor.prewarmThread({
      teamId: s.team.id,
      threadId: singleFlightThread,
    });
    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId: singleFlightThread,
      kind: 'user',
      prompt: 'concurrent turn',
      messageId: 'step-prewarm-concurrent',
    });
    const [, turnResult] = await Promise.all([prewarmPromise, turnPromise]);
    expect(turnResult.status).toBe('completed');
    expect(openedCount).toBe(1);

    const noCredDir = makeTestTempDir('coord-prewarm-nocred-');
    disposables.push(() => rmSync(noCredDir, { recursive: true, force: true }));
    const coordNoCred = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: noCredDir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(noCredDir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      disableAutoSuggestions: true,
      prewarmMainThreads: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordNoCred.close());
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(openedCount).toBe(1);
    await coordNoCred.close();

    seedCustomProviderAndRoute(s, { keySuffix: 'startup-prewarm' });
    seedMainThread(s, 'chief-background-test', { updatedAt: nowMs() + 5_000 });
    const withCredDir = makeTestTempDir('coord-prewarm-cred-');
    disposables.push(() => rmSync(withCredDir, { recursive: true, force: true }));
    const coordWithCred = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: withCredDir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(withCredDir, 'streams'),
      logger: silentLogger,
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      disableAutoSuggestions: true,
      prewarmMainThreads: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordWithCred.close());

    await waitUntil(() => openedCount === 2);
    expect(openedCount).toBe(2);
    expect(coordWithCred.supervisor.hasSession(singleFlightThread)).toBe(true);
    expect(coordWithCred.supervisor.hasSession('chief-background-test')).toBe(false);
  });

  test('persists measured ttftMs on chiefTurnUsage when tokens stream', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-ttft');

    const ttftTimers: Array<ReturnType<typeof setTimeout>> = [];
    disposables.push(() => {
      for (const timer of ttftTimers.splice(0)) clearTimeout(timer);
    });
    const basePi = createCoordinatorRuntimeRegistry().get('pi');
    const runtime: Runtime = {
      ...basePi,
      async installation(): Promise<InstallationSnapshot> {
        return { kind: 'available', via: 'executable', command: '/bin/fake-pi', version: '1.0.0' };
      },
      async session() {
        return createFakeCoordinatorSession({
          id: 'native-ttft-1',
          onPrompt: (_input, emit) => {
            const timer = setTimeout(() => {
              emit([
                { kind: 'text_delta', text: 'first token' },
                {
                  kind: 'usage',
                  usage: {
                    tokens: { input: 100, output: 20 },
                    context: { tokens: 120, contextWindow: 200_000, percent: 0.06 },
                  },
                },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            }, 35);
            ttftTimers.push(timer);
          },
          onDispose: () => {
            for (const timer of ttftTimers.splice(0)) clearTimeout(timer);
          },
        });
      },
    };

    const supervisor = makeSupervisor(s, runtime);

    const stepId = 'step-ttft-1';
    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'measure ttft',
      messageId: stepId,
    });
    expect(result.status).toBe('completed');

    const usageRow = s.db
      .select()
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.stepId, stepId))
      .get();
    expect(usageRow).toBeDefined();
    expect(usageRow?.ttftMs).not.toBeNull();
    expect(usageRow?.ttftMs ?? 0).toBeGreaterThanOrEqual(20);
  });

  test('publishes user message before microtask-scheduled wake awaiting_model activity', async () => {
    const s = bootServer({ authToken: null });
    disposables.push(() => s.dispose());
    const threadId = seedMainThread(s, 'chief-thread-composer-order');
    seedCustomProviderAndRoute(s, { keySuffix: 'composer-order' });

    setCoordinatorWake((wokenThreadId) => {
      queueMicrotask(() => {
        s.convHub.publishActivity(wokenThreadId, {
          stepId: 'step-composer-order',
          phase: 'awaiting_model',
          at: Date.now(),
        });
      });
    });

    const res = await req(s.app, 'POST', `/api/conversations/${threadId}/messages`, {
      content: 'hi from composer',
      clientMessageId: 'composer-ord-1',
    });
    expect(res.status).toBe(201);
    await Promise.resolve();

    const lastActivity = s.convHub.getLastActivity(threadId);
    expect(lastActivity?.phase).toBe('awaiting_model');
  });
});
