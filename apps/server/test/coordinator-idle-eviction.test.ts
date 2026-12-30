import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
} from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  provider as providerTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { DEFAULT_COORDINATOR_IDLE_CLOSE_MS } from '../src/services/coordinator/oar-coordinator-supervisor/idle-eviction.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { sendChiefMessage } from '../src/services/coordinator/service.js';
import { cleanupCoordinatorPiAgentDir } from '../src/services/oar/oar-pi-agent-dir.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-coordinator-idle-eviction';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

interface FakeRuntimeOptions {
  readonly nativeSessionId?: string;
  readonly failResumeWithMissing?: boolean;
  readonly onPrompt?: (
    input: string,
    emit: (event: RawEvent) => void,
    controls: { sessionId: string; seq: () => number },
  ) => Promise<ControlOutcome> | ControlOutcome;
}

function makeAccepted(sessionId: string, seqNum = 0): ControlOutcome {
  return {
    kind: 'accepted',
    seq: seqNum,
    requestId: `fake-req-${seqNum}`,
    request: {
      kind: 'request',
      id: `fake-req-${seqNum}`,
      seq: seqNum,
      receivedAt: Date.now(),
      sessionId,
      agentPath: [],
      direction: 'toRuntime',
      body: { kind: 'native', type: 'control', native: {} },
    },
    response: {
      kind: 'response',
      requestId: `fake-req-${seqNum}`,
      seq: seqNum,
      receivedAt: Date.now(),
      sessionId,
      agentPath: [],
      body: { kind: 'answered', native: {} },
    },
  };
}

function createFakeOarRuntime(opts: FakeRuntimeOptions = {}): {
  runtime: Runtime;
  openedOptions: SessionOptions[];
  prompts: string[];
  reopenedIds: string[];
  disposedCount: () => number;
} {
  const openedOptions: SessionOptions[] = [];
  const prompts: string[] = [];
  const reopenedIds: string[] = [];
  let disposed = 0;
  let freshCount = 0;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const queryNull = () => ({ value: null, freshness: 'live' as const, seq: 0 });
  const runtime: Runtime = {
    ...baseRuntime,
    async installation(): Promise<AvailableInstallation> {
      return { kind: 'available', via: 'executable', command: 'fake', version: '1.0.0-fake' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      openedOptions.push(options);
      if (options.resume !== undefined) {
        reopenedIds.push(options.resume);
        if (opts.failResumeWithMissing) {
          throw new Error(`native session ${options.resume} not found`);
        }
      }
      freshCount += 1;
      const sessionId =
        options.resume ??
        (opts.nativeSessionId !== undefined
          ? `${opts.nativeSessionId}-${freshCount}`
          : `fake-native-${freshCount}`);
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      const seq = () => nextSeq++;

      return {
        id: sessionId,
        placement: null,
        capabilities: { queue: { durable: false }, attribution: 'none', images: false },
        events: () => () => {},
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(input: string): Promise<ControlOutcome> {
          prompts.push(input);
          if (opts.onPrompt) {
            return opts.onPrompt(input, emit, { sessionId, seq });
          }
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: `ack:${input}` },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
          return makeAccepted(sessionId);
        },
        async deliver(): Promise<never> {
          throw new Error('deliver unused in test');
        },
        async queue(): Promise<ControlOutcome> {
          return makeAccepted(sessionId);
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: makeAccepted(sessionId) };
        },
        async abort(): Promise<ControlOutcome> {
          return makeAccepted(sessionId);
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
          seq: 0,
        }),
        contextUsage: queryNull,
        status: () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq: 0 }),
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose(): Promise<void> {
          disposed += 1;
        },
      } satisfies Session;
    },
  };

  return {
    runtime,
    openedOptions,
    prompts,
    reopenedIds,
    disposedCount: () => disposed,
  };
}

function bootTestServer(): TestServer {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  return s;
}

function createThread(s: TestServer, threadId = `thread-${newRecordId()}`): string {
  const now = nowMs();
  const chiefId = 'chief-idle-eviction';
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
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
      title: 'Idle eviction test thread',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  return threadId;
}

function seedCoordinatorProvider(s: TestServer, key: string): void {
  const now = nowMs();
  s.db
    .insert(providerTable)
    .values({
      id: `provider-${key}`,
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
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
}

function insertHistoryPair(
  s: TestServer,
  threadId: string,
  userText: string,
  assistantText: string,
): void {
  const now = nowMs();
  s.db
    .insert(chiefMessage)
    .values([
      {
        id: `msg-u-${newRecordId()}`,
        threadId,
        role: 'user',
        content: [{ type: 'text', text: userText }],
        createdAt: now - 10,
      },
      {
        id: `msg-a-${newRecordId()}`,
        threadId,
        role: 'assistant',
        content: [{ type: 'text', text: assistantText }],
        createdAt: now - 5,
      },
    ])
    .run();
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeSupervisor(
  s: TestServer,
  fake: ReturnType<typeof createFakeOarRuntime>,
  extra: {
    idleCloseMs?: number;
    idleSweepIntervalMs?: number;
    now?: () => number;
    isThreadBusy?: (threadId: string) => boolean;
  } = {},
): OarCoordinatorSupervisor {
  const streamsDir = join(s.dataDir, 'coordinator');
  const store = new OarStreamStore({ db: s.db, streamsDir });
  const supervisor = new OarCoordinatorSupervisor({
    db: s.db,
    store,
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    convHub: s.convHub,
    hub: s.hub,
    user: s.user,
    box: s.secretBox,
    dataDir: s.dataDir,
    registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
    ...extra,
  });
  disposables.push(() => supervisor.disposeAll());
  return supervisor;
}

describe('coordinator idleCloseMs eviction and pi-agent cleanup', () => {
  test('evicts idle thread session after idleCloseMs elapses and preserves DB history', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime();
    let clock = 1_700_000_000_000;
    const supervisor = makeSupervisor(s, fake, {
      idleCloseMs: 60_000,
      idleSweepIntervalMs: 25,
      now: () => clock,
    });
    const threadId = createThread(s);
    insertHistoryPair(s, threadId, 'Remember alpha-42', 'Saved alpha-42.');

    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'ping',
    });
    expect(res.status).toBe('completed');
    expect(fake.disposedCount()).toBe(0);
    expect(supervisor.hasWarmSession(threadId)).toBe(true);
    expect(DEFAULT_COORDINATOR_IDLE_CLOSE_MS).toBe(30 * 60_000);

    clock += 59_999;
    await waitFor(80);
    expect(fake.disposedCount()).toBe(0);
    expect(supervisor.hasWarmSession(threadId)).toBe(true);

    clock += 1;
    await waitFor(120);
    expect(fake.disposedCount()).toBe(1);
    expect(supervisor.hasWarmSession(threadId)).toBe(false);

    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, res.sessionId)).get();
    expect(row?.status).toBe('disposed');

    const messages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    expect(messages.length).toBe(2);
  });

  test('never evicts active or busy thread sessions when idle timer fires', async () => {
    const s = await bootTestServer();
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = createFakeOarRuntime({
      async onPrompt(_input, emit, { sessionId, seq }) {
        await turnGate;
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            type: 'assistant',
            events: [
              { kind: 'text_delta', text: 'finished active turn' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
            native: {},
          },
        });
        return makeAccepted(sessionId);
      },
    });
    let clock = 1_700_000_000_000;
    const supervisor = makeSupervisor(s, fake, {
      idleCloseMs: 60_000,
      idleSweepIntervalMs: 20,
      now: () => clock,
    });
    const threadId = createThread(s);

    const inFlight = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'long turn',
    });
    await waitFor(40);
    expect(supervisor.hasActiveTurn(threadId)).toBe(true);

    clock += 10 * 60_000;
    await waitFor(120);
    expect(fake.disposedCount()).toBe(0);
    expect(supervisor.hasActiveTurn(threadId)).toBe(true);

    releaseTurn();
    const res = await inFlight;
    expect(res.status).toBe('completed');
    expect(fake.disposedCount()).toBe(0);
  });

  test('never evicts thread when external isThreadBusy predicate returns true', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime();
    let clock = 1_700_000_000_000;
    let busy = true;
    const supervisor = makeSupervisor(s, fake, {
      idleCloseMs: 60_000,
      idleSweepIntervalMs: 20,
      now: () => clock,
      isThreadBusy: () => busy,
    });
    const threadId = createThread(s);

    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
    });
    expect(res.status).toBe('completed');

    clock += 5 * 60_000;
    await waitFor(100);
    expect(fake.disposedCount()).toBe(0);

    busy = false;
    await waitFor(100);
    expect(fake.disposedCount()).toBe(1);
  });

  test('removes disposed coordinator session pi-agent/<sessionId> directory without touching siblings', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime();
    const supervisor = makeSupervisor(s, fake);
    const threadId = createThread(s);

    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
    });
    const sessionPiDir = join(s.dataDir, 'pi-agent', res.sessionId);
    const siblingPiDir = join(s.dataDir, 'pi-agent', 'other-active-session');
    mkdirSync(sessionPiDir, { recursive: true });
    writeFileSync(join(sessionPiDir, 'auth.json'), '{}');
    mkdirSync(siblingPiDir, { recursive: true });
    writeFileSync(join(siblingPiDir, 'auth.json'), '{}');

    await supervisor.disposeThreadSession(threadId);

    expect(existsSync(sessionPiDir)).toBe(false);
    expect(existsSync(siblingPiDir)).toBe(true);

    // Path traversal segments must never delete directories outside pi-agent/.
    const outsideDir = join(s.dataDir, 'keep-outside');
    mkdirSync(outsideDir, { recursive: true });
    cleanupCoordinatorPiAgentDir(s.dataDir, '../keep-outside');
    expect(existsSync(outsideDir)).toBe(true);
  });

  test('idle eviction also cleans up pi-agent/<sessionId> directory', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime();
    let clock = 1_700_000_000_000;
    const supervisor = makeSupervisor(s, fake, {
      idleCloseMs: 60_000,
      idleSweepIntervalMs: 20,
      now: () => clock,
    });
    const threadId = createThread(s);
    const res = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
    });
    const sessionPiDir = join(s.dataDir, 'pi-agent', res.sessionId);
    mkdirSync(sessionPiDir, { recursive: true });
    writeFileSync(join(sessionPiDir, 'auth.json'), '{}');

    clock += 60_000;
    await waitFor(120);
    expect(fake.disposedCount()).toBe(1);
    expect(existsSync(sessionPiDir)).toBe(false);
  });

  test('next turn on an evicted thread cold-starts with prior DB history via buildColdStartHandoff', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime({ failResumeWithMissing: true });
    let clock = 1_700_000_000_000;
    const supervisor = makeSupervisor(s, fake, {
      idleCloseMs: 60_000,
      idleSweepIntervalMs: 20,
      now: () => clock,
    });
    const threadId = createThread(s);
    insertHistoryPair(s, threadId, 'Remember code cobalt-99', 'Noted cobalt-99.');

    const turn1 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'first turn',
    });
    expect(turn1.status).toBe('completed');

    clock += 60_000;
    await waitFor(120);
    expect(fake.disposedCount()).toBe(1);

    const turn2 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'what was the code?',
    });
    expect(turn2.status).toBe('completed');
    expect(fake.reopenedIds.length).toBeGreaterThanOrEqual(1);
    const secondPrompt = fake.prompts[1] ?? '';
    expect(secondPrompt).toContain(
      '[Conversation handoff summary — prior turns before runtime session refresh]',
    );
    expect(secondPrompt).toContain('Remember code cobalt-99');
    expect(secondPrompt).toContain('Noted cobalt-99.');
  });

  test('clears idle sweep timer on disposeAll and unrefs timer handles', async () => {
    const s = await bootTestServer();
    const fake = createFakeOarRuntime();
    const unrefSpy = vi.fn();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const createdTimers: ReturnType<typeof setInterval>[] = [];
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      _fn: () => void,
      ms?: number,
    ) => {
      const handle = realSetInterval(() => {}, Math.max(ms ?? 60_000, 60_000));
      createdTimers.push(handle);
      const origUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return origUnref();
      };
      return handle;
    }) as typeof setInterval);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    try {
      const supervisor = makeSupervisor(s, fake, { idleCloseMs: 60_000 });
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      const handle = setIntervalSpy.mock.results[0]?.value;
      await supervisor.disposeAll();
      expect(clearIntervalSpy).toHaveBeenCalledWith(handle);
    } finally {
      for (const timer of createdTimers) realClearInterval(timer);
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  test('startCoordinator wires idleCloseMs with unref timer and evicts idle threads', async () => {
    const s = await bootTestServer();
    const threadId = createThread(s);
    seedCoordinatorProvider(s, threadId);
    const fake = createFakeOarRuntime();
    let clock = 1_700_000_000_000;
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
        dataDir: s.dataDir,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      tickMs: 60_000,
      idleCloseMs: 500,
      now: () => clock,
    });
    disposables.push(() => coordinator.close());

    sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'hello coordinator' },
    );
    coordinator.wake(threadId);
    await coordinator.idle();
    expect(fake.disposedCount()).toBe(0);

    clock += 600;
    await waitFor(300);
    expect(fake.disposedCount()).toBe(1);
  });
});
