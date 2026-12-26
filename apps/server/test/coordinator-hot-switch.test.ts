import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  OarRuntimeSession,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief, chiefThread, machine } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { warnTeamsWithoutCoordinatorRule } from '../src/services/coordinator/boot-guard.js';
import { setCoordinatorPrewarm } from '../src/services/coordinator/coordinator-mode.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { markPresence } from '../src/services/machines/machine-presence.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

function machineDepsOf(s: TestServer) {
  return {
    db: s.db,
    box: s.secretBox,
    hub: s.hub,
    machineHub: s.machineHub,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
}

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  setCoordinatorPrewarm(() => {});
  for (const dispose of disposables.splice(0)) await dispose();
});

function createConfigureOnlyRuntime(opts?: {
  readonly delayConfigureMs?: number;
  readonly holdTurnGate?: { promise: Promise<void> };
}) {
  const configures: Array<{ readonly model?: string; readonly effort?: string | null }> = [];
  const openedOptions: SessionOptions[] = [];
  let sessions = 0;
  let disposedCount = 0;
  let liveModel: string | undefined;
  let liveEffort: string | undefined;

  const baseAcp = createCoordinatorRuntimeRegistry().get('antigravity');
  const runtime: Runtime = {
    ...baseAcp,
    id: 'antigravity',
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake-agy', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessions += 1;
      openedOptions.push(options);
      if (sessions === 1) {
        liveModel = options.model;
        liveEffort = options.effort;
      }
      const sessionId = options.resume ?? `native-agy-${sessions}`;
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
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
      const accepted = () => ({ kind: 'accepted' as const });
      const makeSession = (): OarRuntimeSession => ({
        id: sessionId,
        rawEvents(observer) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async configure(config) {
          configures.push(config);
          if (opts?.delayConfigureMs) {
            await new Promise((r) => setTimeout(r, opts.delayConfigureMs));
          }
          if (config.model !== undefined) liveModel = config.model;
          if (config.effort !== undefined) liveEffort = config.effort ?? undefined;
          return accepted();
        },
        async prompt() {
          emit([{ kind: 'turn_started', prompt: 'run' } as never]);
          if (opts?.holdTurnGate) {
            await opts.holdTurnGate.promise;
          }
          emit([
            { kind: 'assistant_text', delta: `reply:${liveModel}:${liveEffort}` } as never,
            { kind: 'turn_ended', outcome: { kind: 'completed' } } as never,
          ]);
          return accepted();
        },
        async deliver() {
          return { landed: 'prompted' as const, inputId: 'in-1', result: accepted() };
        },
        async abort() {
          emit([{ kind: 'turn_ended', outcome: { kind: 'exited' } } as never]);
          return accepted();
        },
        async dispose() {
          disposedCount += 1;
        },
      });
      return makeSession() as unknown as ReturnType<Runtime['session']>;
    },
  };

  return {
    runtime,
    configures,
    openedOptions,
    sessions: () => sessions,
    disposedCount: () => disposedCount,
    liveModel: () => liveModel,
    liveEffort: () => liveEffort,
  };
}

function seedAntigravityMachine(server: ReturnType<typeof bootServer>) {
  const now = Date.now();
  const machineId = insertMachine(server, { name: 'mac-local-agy' });
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    antigravity: {
      installed: true,
      authenticated: true,
      models: [
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'gemini-3.8-pro', name: 'Gemini 3.8 Pro' },
      ],
    },
    runtimes: [
      {
        runtime: 'antigravity',
        installState: 'available',
        installable: true,
        authState: 'logged_in',
        models: [
          { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          { id: 'gemini-3.8-pro', name: 'Gemini 3.8 Pro' },
        ],
        probedAt: now,
      },
    ],
    accounts: {
      antigravity: {
        activeAccountId: 'acct-agy-1',
        accounts: [{ id: 'acct-agy-1', label: 'AGY Primary', state: 'signed-in', paused: false }],
      },
    },
  };
  mkdirSync(join(server.dataDir, 'accounts', 'antigravity', 'acct-agy-1'), { recursive: true });
  server.db
    .update(machine)
    .set({ kind: 'local', online: true, lastSeenAt: now, capabilities })
    .where(eq(machine.id, machineId))
    .run();
  return { machineId, capabilities };
}

function seedThread(server: ReturnType<typeof bootServer>, threadId: string) {
  const ts = nowMs();
  const chiefId = `chief-${threadId}`;
  server.db
    .insert(chief)
    .values({ id: chiefId, teamId: server.team.id, userId: server.user.id, createdAt: ts })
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
      title: `Thread ${threadId}`,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return threadId;
}

describe('Coordinator live hot-switch, coalescing, split-brain guard, resume timeout, and boot-guard', () => {
  test('session exposing only configure() hot-switches model and effort-only with unchanged runEpoch', async () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    seedAntigravityMachine(server);
    const threadId = seedThread(server, 'thread-hot-configure');
    const scripted = createConfigureOnlyRuntime();

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      homeDir: server.dataDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: scripted.runtime } }),
      defaultRuntime: 'antigravity',
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'first',
      messageId: 'msg-hot-1',
      runtime: 'antigravity',
      model: 'gemini-3.8-flash',
      effort: 'low',
    });
    expect(turn1.status).toBe('completed');
    expect(turn1.runEpoch).toBe(1);
    expect(scripted.sessions()).toBe(1);

    const modelSwitch = await supervisor.switchModelOrEffort(threadId, {
      model: 'gemini-3.8-pro',
    });
    expect(modelSwitch).toEqual({ ok: true, mode: 'hot_switch' });
    expect(scripted.sessions()).toBe(1);
    expect(scripted.configures).toEqual([{ model: 'gemini-3.8-pro' }]);

    const effortSwitch = await supervisor.switchModelOrEffort(threadId, {
      model: 'gemini-3.8-pro',
      effort: 'high',
    });
    expect(effortSwitch).toEqual({ ok: true, mode: 'hot_switch' });
    expect(scripted.sessions()).toBe(1);
    expect(scripted.configures).toEqual([{ model: 'gemini-3.8-pro' }, { effort: 'high' }]);

    const noopSwitch = await supervisor.switchModelOrEffort(threadId, {
      model: 'gemini-3.8-pro',
      effort: 'high',
    });
    expect(noopSwitch).toEqual({ ok: true, mode: 'unchanged' });
    expect(scripted.configures).toHaveLength(2);

    const turn2 = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'second',
      messageId: 'msg-hot-2',
      runtime: 'antigravity',
      model: 'gemini-3.8-pro',
      effort: 'high',
    });
    expect(turn2.status).toBe('completed');
    expect(turn2.runEpoch).toBe(1);
    expect(scripted.sessions()).toBe(1);
  });

  test('concurrent rapid PUT model switches while idle all return 200 and converge to High', async () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    seedAntigravityMachine(server);
    const threadId = seedThread(server, 'thread-rapid-coalesce');
    const scripted = createConfigureOnlyRuntime({ delayConfigureMs: 40 });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      homeDir: server.dataDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: scripted.runtime } }),
      defaultRuntime: 'antigravity',
    });
    disposables.push(() => supervisor.disposeAll());
    server.ctx.oarCoordinatorSupervisor = supervisor;

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'warm',
      messageId: 'msg-rapid-1',
      runtime: 'antigravity',
      model: 'gemini-3.8-flash',
      effort: 'minimal',
    });

    const url = `/api/teams/${server.team.id}/chief/threads/${threadId}/model`;
    const pLow = req(server.app, 'PUT', url, {
      model: { provider: 'antigravity', modelId: 'gemini-3.8-flash', thinkingLevel: 'low' },
    });
    const pMedium = req(server.app, 'PUT', url, {
      model: { provider: 'antigravity', modelId: 'gemini-3.8-flash', thinkingLevel: 'medium' },
    });
    const pHigh = req(server.app, 'PUT', url, {
      model: { provider: 'antigravity', modelId: 'gemini-3.8-flash', thinkingLevel: 'high' },
    });
    const responses = await Promise.all([pLow, pMedium, pHigh]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);

    expect(scripted.liveEffort()).toBe('high');
    expect(scripted.configures.map((c) => c.effort)).toEqual(['low', 'high']);

    const row = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
    expect(row?.modelChoice?.thinkingLevel).toBe('high');
  });

  test('real inFlight turn returns 409 and leaves SQLite chief_thread.modelChoice unchanged', async () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    seedAntigravityMachine(server);
    const threadId = seedThread(server, 'thread-inflight-409');

    let releaseTurn!: () => void;
    const holdTurnGate = {
      promise: new Promise<void>((resolve) => {
        releaseTurn = resolve;
      }),
    };
    const scripted = createConfigureOnlyRuntime({ holdTurnGate });

    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      homeDir: server.dataDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: scripted.runtime } }),
      defaultRuntime: 'antigravity',
    });
    disposables.push(() => supervisor.disposeAll());
    server.ctx.oarCoordinatorSupervisor = supervisor;

    const initialChoice = {
      provider: 'antigravity',
      modelId: 'gemini-3.8-flash',
      thinkingLevel: 'low' as const,
    };
    server.db
      .update(chiefThread)
      .set({ modelChoice: initialChoice })
      .where(eq(chiefThread.id, threadId))
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'busy',
      messageId: 'msg-busy-1',
      runtime: 'antigravity',
      model: 'gemini-3.8-flash',
      effort: 'low',
    });

    while (!supervisor.hasActiveTurn(threadId)) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const res = await req(
      server.app,
      'PUT',
      `/api/teams/${server.team.id}/chief/threads/${threadId}/model`,
      {
        model: { provider: 'antigravity', modelId: 'gemini-3.8-pro', thinkingLevel: 'high' },
      },
    );
    expect(res.status).toBe(409);

    const row = server.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
    expect(row?.modelChoice).toEqual(initialChoice);

    releaseTurn();
    await turnPromise;
  });

  test('boot-guard does not warn when a local machine has a usable Antigravity account', () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    const { machineId } = seedAntigravityMachine(server);
    // Simulate cold server boot before runner connects over WebSocket.
    server.db.update(machine).set({ online: false }).where(eq(machine.id, machineId)).run();

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const missing = warnTeamsWithoutCoordinatorRule(server.db, logger);
    expect(missing).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('local machine presence reporting usable account triggers prewarmCoordinator for main thread', () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    const machineId = insertMachine(server, { name: 'local-prewarm-mac' });
    server.db
      .update(machine)
      .set({ kind: 'local', online: false })
      .where(eq(machine.id, machineId))
      .run();
    const threadId = seedThread(server, 'thread-main-prewarm');

    const prewarmed: string[] = [];
    setCoordinatorPrewarm((tid) => prewarmed.push(tid));

    markPresence(machineDepsOf(server), machineId, {
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-1',
            accounts: [{ id: 'acct-1', label: 'Primary', state: 'signed-in', paused: false }],
          },
        },
      },
    });
    expect(prewarmed).toEqual([threadId]);
  });

  test('slow resume past resumeTimeoutMs falls back to fresh native session', async () => {
    const server = bootServer({ authToken: null });
    disposables.push(() => server.dispose());
    const streamsDir = join(server.dataDir, 'streams');
    const store = new OarStreamStore({ db: server.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: server.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: server.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      parentChiefThreadId: 'thread-timeout',
      dispatchClientMessageId: 'thread-timeout',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'stale-native-slow',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
    });

    const scripted = createConfigureOnlyRuntime();
    let releaseLateResume!: () => void;
    const lateResumeDisposed = vi.fn();

    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: scripted.runtime } }),
      store,
      lifecycleStore,
      cwd: server.dataDir,
      resumeTimeoutMs: 40,
      reopenSession: async () => {
        await new Promise<void>((resolve) => {
          releaseLateResume = resolve;
        });
        return {
          id: 'stale-native-slow',
          rawEvents: () => () => {},
          prompt: async () => ({ kind: 'accepted' as const }),
          deliver: async () => ({
            landed: 'prompted' as const,
            inputId: 'in',
            result: { kind: 'accepted' as const },
          }),
          abort: async () => ({ kind: 'accepted' as const }),
          dispose: async () => {
            lateResumeDisposed();
          },
        } as unknown as OarRuntimeSession;
      },
    });
    disposables.push(() => live.dispose());

    expect(live.recoveredFreshNative).toBe(true);
    expect(live.runtimeSessionId).not.toBe('stale-native-slow');
    expect(scripted.sessions()).toBe(1);

    releaseLateResume();
    await new Promise((r) => setTimeout(r, 20));
    expect(lateResumeDisposed).toHaveBeenCalledTimes(1);
  });
});
