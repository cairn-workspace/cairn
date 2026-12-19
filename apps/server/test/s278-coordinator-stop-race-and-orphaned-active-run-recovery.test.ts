import { join } from 'node:path';
import {
  type AvailableInstallation,
  type DeliverOptions,
  OAR_HARNESS_RUNTIME_IDS,
  type Runtime,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { NOTHING_TO_STOP } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  provider as providerTable,
  session,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import { setCoordinatorSignal } from '../src/services/coordinator/coordinator-signal.js';
import {
  endDeadChiefTurn,
  sweepOverlongChiefTurns,
} from '../src/services/coordinator/coordinator-turns.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { DEAD_TURN_MS } from '../src/services/tasks/dispatch-timeouts.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s278-stop-race';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  setCoordinatorSignal(() => {});
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

interface FakeRuntimeOptions {
  readonly id?: string;
  readonly onPrompt?: (
    input: string,
    emit: (events: unknown[]) => void,
    controls: { sessionId: string },
  ) => Promise<void> | void;
  readonly onDeliver?: (
    input: string,
    options: DeliverOptions | undefined,
  ) => Promise<{ landed: 'rejected'; reason: string }> | { landed: 'rejected'; reason: string };
}

function createFakeOarRuntime(opts: FakeRuntimeOptions = {}): {
  runtime: Runtime;
  openedCount: () => number;
  disposedCount: () => number;
  prompts: string[];
} {
  let opened = 0;
  let disposed = 0;
  const prompts: string[] = [];

  const runtimeImpl = {
    id: opts.id ?? 'pi',
    async installation() {
      return {
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/bin/fake',
        version: '1.0.0-fake',
      };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      opened += 1;
      let isDisposed = false;
      const sessionId = options.resume ?? `fake-s278-session-${opened}`;
      let nextSeq = 0;
      const observers = new Set<(record: object) => void>();
      const emit = (events: unknown[]) => {
        const record = {
          kind: 'frame',
          seq: nextSeq++,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { type: 'assistant', events },
        };
        for (const observer of observers) observer(record);
      };

      return {
        id: sessionId,
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(input: string) {
          if (isDisposed) {
            throw new Error('prompt called on disposed session');
          }
          prompts.push(input);
          if (opts.onPrompt) {
            await opts.onPrompt(input, emit, { sessionId });
            return { kind: 'accepted' as const };
          }
          emit([
            { kind: 'text_delta', text: `ack:${input}` },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ]);
          return { kind: 'accepted' as const };
        },
        async deliver(input: string, deliverOptions?: DeliverOptions) {
          if (opts.onDeliver) {
            return opts.onDeliver(input, deliverOptions);
          }
          return { landed: 'rejected' as const, reason: 'not_steerable' };
        },
        async abort() {
          return { kind: 'accepted' as const };
        },
        async dispose() {
          isDisposed = true;
          disposed += 1;
        },
      };
    },
  };

  return {
    runtime: runtimeImpl as never,
    openedCount: () => opened,
    disposedCount: () => disposed,
    prompts,
  };
}

function seedChiefThread(s: TestServer, id: string): string {
  const now = nowMs();
  const chiefId = `chief-${id}`;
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
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
    })
    .run();
  return id;
}

function seedCoordinatorProvider(s: TestServer, key: string): void {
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
      createdAt: nowMs(),
      updatedAt: nowMs(),
    })
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('s278: coordinator stopTurn race & orphaned activeRun recovery', () => {
  test('OarCoordinatorSupervisor.stopTurn drains queued turns on a fresh session instead of hanging or using a disposed session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    let releaseTurnA!: () => void;
    const turnABarrier = new Promise<void>((resolve) => {
      releaseTurnA = resolve;
    });
    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit) => {
        if (input === 'turn-a') {
          await turnABarrier;
        }
        emit([
          { kind: 'text_delta', text: `done:${input}` },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
      },
    });

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
    });
    disposables.push(() => supervisor.disposeAll());

    const threadId = seedChiefThread(s, 's278-queued-turn');
    const turnAPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn-a',
      messageId: 'msg-a',
    });
    await waitFor(() => supervisor.hasActiveTurn(threadId));

    const turnBPromise = supervisor.enqueueTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn-b',
      messageId: 'msg-b',
    });

    const stopOutcome = await supervisor.stopTurn(threadId);
    expect(stopOutcome).toEqual({ delegated: true });
    releaseTurnA();

    const turnAResult = await turnAPromise;
    expect(turnAResult.status).toBe('aborted');

    const turnBResult = await Promise.race([
      turnBPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('turn B hung after stopTurn')), 2_500),
      ),
    ]);
    expect(turnBResult.status).toBe('completed');
    expect(turnBResult.assistantText).toMatch(/^done:[\s\S]*turn-b$/);
    expect(fake.openedCount()).toBeGreaterThanOrEqual(2);
  });

  test('isolated-stack E2E: send follow-up + POST /stop race self-recovers without leaving orphaned activeRun', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'chief-s278-e2e-race');
    seedCoordinatorProvider(s, 'e2e-race');

    let releaseTurnA!: () => void;
    const turnABarrier = new Promise<void>((resolve) => {
      releaseTurnA = resolve;
    });
    let turnAStarted = false;

    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit) => {
        if (input.includes('first-turn-prompt')) {
          turnAStarted = true;
          await turnABarrier;
        }
        emit([
          { kind: 'text_delta', text: `reply:${input.slice(0, 40)}` },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
      },
      onDeliver: async () => ({ landed: 'rejected', reason: 'stopping' }),
    });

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
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    s.ctx.oarCoordinatorSupervisor = coordinator.supervisor;
    setCoordinatorWake((tid) => coordinator.wake(tid));
    setCoordinatorSignal((tid, kind) =>
      kind === 'steer' ? coordinator.signalSteer(tid) : coordinator.signalStop(tid),
    );

    const headers = {
      authorization: `Bearer ${OWNER_TOKEN}`,
      'content-type': 'application/json',
    };

    const resA = await s.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: 'first-turn-prompt' }),
    });
    expect(resA.status).toBe(201);
    await waitFor(() => turnAStarted && coordinator.supervisor.hasActiveTurn(threadId));

    const resB = await s.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: 'followup-after-stop' }),
    });
    expect(resB.status).toBe(201);

    const stopRes = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${threadId}/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    releaseTurnA();

    await waitFor(() => {
      const row = s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get();
      return row?.activeRun === null;
    }, 15_000);
    await coordinator.idle();

    expect(fake.prompts.some((p) => p.includes('followup-after-stop'))).toBe(true);
    const remainingPending = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .filter((r) => r.state === 'pending');
    expect(remainingPending).toHaveLength(0);
  });

  test('parametric invariant holds across all 24 OAR harnesses on stopTurn with orphaned pending steer', async () => {
    expect(OAR_HARNESS_RUNTIME_IDS).toHaveLength(24);

    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const wokenThreads: string[] = [];
    setCoordinatorWake((tid) => wokenThreads.push(tid));

    for (const harness of OAR_HARNESS_RUNTIME_IDS) {
      let releaseTurn!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const fake = createFakeOarRuntime({
        id: harness,
        onPrompt: async (input, emit) => {
          if (input === `turn-a-${harness}`) await barrier;
          emit([
            { kind: 'text_delta', text: `ok:${harness}` },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ]);
        },
      });
      const registry = createCoordinatorRuntimeRegistry({
        overrides: { [harness]: fake.runtime },
      });
      const supervisor = new OarCoordinatorSupervisor({
        box: s.secretBox,
        db: s.db,
        store,
        streamsDir,
        attachmentsDir: s.attachmentsDir,
        machineHub: s.machineHub,
        registry,
        defaultRuntime: harness,
      });

      const threadId = seedChiefThread(s, `s278-harness-${harness}`);
      const turnAPromise = supervisor.runTurn({
        teamId: s.team.id,
        threadId,
        kind: 'user',
        prompt: `turn-a-${harness}`,
        messageId: `step-a-${harness}`,
        runtime: harness,
      });
      await waitFor(() => supervisor.hasActiveTurn(threadId));

      const steerId = newRecordId();
      s.db
        .insert(coordinatorInput)
        .values({
          id: steerId,
          threadId,
          stepId: `step-a-${harness}`,
          kind: 'steer',
          ownerMessageIds: [],
          content: `queued-steer-${harness}`,
          conversationId: null,
          state: 'pending',
          attempt: 1,
          entryId: null,
          successorStepId: null,
          createdAt: nowMs(),
        })
        .run();

      wokenThreads.length = 0;
      await supervisor.stopTurn(threadId);
      releaseTurn();
      expect((await turnAPromise).status).toBe('aborted');

      const promoted = s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.id, steerId))
        .get();
      expect(promoted?.kind, `harness ${harness} must promote orphaned steer`).toBe('initial');
      expect(promoted?.stepId, `harness ${harness} must reset stepId to row.id`).toBe(steerId);
      expect(wokenThreads, `harness ${harness} must wake coordinator after stopTurn`).toContain(
        threadId,
      );

      await supervisor.disposeAll();
    }
  });

  test('POST /stop self-heals orphaned activeRun (with or without orphaned pending steer) and still returns 409 when genuinely idle', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const headers = {
      authorization: `Bearer ${OWNER_TOKEN}`,
      'content-type': 'application/json',
    };

    const staleThread = seedChiefThread(s, 's278-stop-stale-only');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, staleThread))
      .run();

    const resA = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${staleThread}/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(resA.status).toBe(200);
    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, staleThread))
        .get()?.activeRun,
    ).toBeNull();

    const orphanedSteerThread = seedChiefThread(s, 's278-stop-orphaned-steer');
    const msgId = newRecordId();
    s.db
      .insert(chiefMessage)
      .values({
        id: msgId,
        threadId: orphanedSteerThread,
        projectId: null,
        role: 'user',
        content: 'stuck follow-up',
        delivery: 'steer',
        createdAt: nowMs(),
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: msgId,
        threadId: orphanedSteerThread,
        stepId: 'dead-step-id',
        kind: 'steer',
        ownerMessageIds: [msgId],
        content: 'stuck follow-up',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, orphanedSteerThread))
      .run();

    const resB = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${orphanedSteerThread}/stop`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      },
    );
    expect(resB.status).toBe(200);
    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, orphanedSteerThread))
        .get()?.activeRun,
    ).toBeNull();
    expect(
      s.db
        .select({ state: coordinatorInput.state })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.id, msgId))
        .get()?.state,
    ).toBe('released');

    const idleThread = seedChiefThread(s, 's278-stop-genuinely-idle');
    const resC = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${idleThread}/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(resC.status).toBe(409);
    const bodyC = (await resC.json()) as { reason?: string };
    expect(bodyC.reason).toBe(NOTHING_TO_STOP);
  });

  test('sweepOverlongChiefTurns self-heals orphaned activeRun (promotes+wakes pending steer, clears stale activeRun, skips active thread)', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const woken: string[] = [];
    setCoordinatorWake((tid) => woken.push(tid));

    const tSteer = seedChiefThread(s, 's278-sweep-steer');
    const steerId = newRecordId();
    s.db
      .insert(coordinatorInput)
      .values({
        id: steerId,
        threadId: tSteer,
        stepId: 'dead-step',
        kind: 'steer',
        ownerMessageIds: [],
        content: 'orphaned steer',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, tSteer))
      .run();

    const tStale = seedChiefThread(s, 's278-sweep-stale');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, tStale))
      .run();

    const tLive = seedChiefThread(s, 's278-sweep-live');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, tLive))
      .run();

    sweepOverlongChiefTurns(
      {
        db: s.db,
        hub: s.hub,
        isCoordinatorThreadActive: (tid) => tid === tLive,
      },
      nowMs(),
    );

    const promoted = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, steerId))
      .get();
    expect(promoted?.kind).toBe('initial');
    expect(woken).toContain(tSteer);

    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, tStale))
        .get()?.activeRun,
    ).toBeNull();

    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, tLive))
        .get()?.activeRun,
    ).toEqual({ phase: 'chief' });
  });

  test('startCoordinator startup recovery promotes orphaned pending steers and clears stale activeRun', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    seedCoordinatorProvider(s, 'startup-recovery');

    const tSteer = seedChiefThread(s, 's278-startup-steer');
    const msgId = newRecordId();
    s.db
      .insert(chiefMessage)
      .values({
        id: msgId,
        threadId: tSteer,
        projectId: null,
        role: 'user',
        content: 'recover-me-on-startup',
        delivery: 'steer',
        createdAt: nowMs(),
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: msgId,
        threadId: tSteer,
        stepId: 'previous-process-step',
        kind: 'steer',
        ownerMessageIds: [msgId],
        content: 'recover-me-on-startup',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, tSteer))
      .run();

    const tStale = seedChiefThread(s, 's278-startup-stale');
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, tStale))
      .run();

    const fake = createFakeOarRuntime();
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
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    await waitFor(() => {
      const r1 = s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, tSteer))
        .get();
      const r2 = s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, tStale))
        .get();
      return r1?.activeRun === null && r2?.activeRun === null;
    }, 15_000);
    await coordinator.idle();

    expect(fake.prompts.some((p) => p.includes('recover-me-on-startup'))).toBe(true);
    expect(
      s.db
        .select({ delivery: chiefMessage.delivery })
        .from(chiefMessage)
        .where(eq(chiefMessage.id, msgId))
        .get()?.delivery,
    ).toBeNull();
  });

  test('endDeadChiefTurn promotes orphaned pending steers and wakes active coordinator instead of retired machineHub', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 's278-dead-turn-wake');
    const now = nowMs();
    const staleAt = now - DEAD_TURN_MS - 10_000;
    const deadStepId = newRecordId();
    const steerId = newRecordId();

    s.db
      .insert(coordinatorInput)
      .values([
        {
          id: deadStepId,
          threadId,
          stepId: deadStepId,
          kind: 'initial',
          ownerMessageIds: [deadStepId],
          content: 'dead-turn-prompt',
          conversationId: 'conv-dead',
          state: 'consumed',
          attempt: 1,
          entryId: 'entry-dead',
          successorStepId: null,
          createdAt: staleAt,
        },
        {
          id: steerId,
          threadId,
          stepId: deadStepId,
          kind: 'steer',
          ownerMessageIds: [steerId],
          content: 'queued-steer-during-dead-turn',
          conversationId: null,
          state: 'pending',
          attempt: 1,
          entryId: null,
          successorStepId: null,
          createdAt: staleAt + 1_000,
        },
      ])
      .run();
    s.db
      .update(chiefThread)
      .set({
        activeRun: { phase: 'chief', stepId: deadStepId, claimedAt: staleAt },
        updatedAt: staleAt,
      })
      .where(eq(chiefThread.id, threadId))
      .run();

    const woken: string[] = [];
    setCoordinatorWake((tid) => woken.push(tid));

    const ended = endDeadChiefTurn(
      { db: s.db, hub: s.hub, convHub: s.convHub },
      s.team.id,
      threadId,
      now,
    );
    expect(ended).toBe(true);
    expect(woken).toContain(threadId);
    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, steerId)).get()?.kind,
    ).toBe('initial');
    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get()?.activeRun,
    ).toEqual({ phase: 'chief' });
  });

  test('isolated-stack HTTP E2E: follow-up message after >5min dead turn wakes active coordinator and settles activeRun', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    seedCoordinatorProvider(s, 'dead-turn-e2e');
    const threadId = seedChiefThread(s, 'chief-s278-dead-turn-e2e');

    let releaseFirstPrompt = () => {};
    let firstPromptStartedResolve = () => {};
    const firstPromptStarted = new Promise<void>((resolve) => {
      firstPromptStartedResolve = resolve;
    });
    const fake = createFakeOarRuntime({
      onPrompt: async (input, emit) => {
        if (input.includes('turn-1-will-stall')) {
          firstPromptStartedResolve();
          await new Promise<void>((resolve) => {
            releaseFirstPrompt = resolve;
          });
          emit([{ kind: 'turn_ended', outcome: { kind: 'aborted' } }]);
          return;
        }
        emit([
          {
            kind: 'text_delta',
            text: input.includes('turn-2-after-dead-turn') ? 'answered-turn-2' : 'other-reply',
          },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
      },
    });

    const coordinatorErrors: string[] = [];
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
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: {
        info: () => {},
        warn: (obj: unknown, msg?: string) => {
          coordinatorErrors.push(`warn:${msg ?? ''}:${JSON.stringify(obj)}`);
        },
        error: (obj: unknown, msg?: string) => {
          coordinatorErrors.push(`error:${msg ?? ''}:${JSON.stringify(obj)}`);
        },
      },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    s.ctx.oarCoordinatorSupervisor = coordinator.supervisor;
    setCoordinatorWake((tid) => coordinator.wake(tid));
    setCoordinatorSignal((tid, kind) => {
      if (kind === 'steer') coordinator.signalSteer(tid);
      else coordinator.signalStop(tid);
    });

    const firstRes = await s.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OWNER_TOKEN}`,
      },
      body: JSON.stringify({ content: 'turn-1-will-stall' }),
    });
    expect(firstRes.status).toBe(201);
    const firstBody = (await firstRes.json()) as { message: { id: string } };
    await firstPromptStarted;

    const staleAt = nowMs() - DEAD_TURN_MS - 15_000;
    s.db
      .update(chiefThread)
      .set({
        activeRun: { phase: 'chief', stepId: firstBody.message.id, claimedAt: staleAt },
        updatedAt: staleAt,
      })
      .where(eq(chiefThread.id, threadId))
      .run();
    const actSpy = vi.spyOn(s.convHub, 'getLastActivity').mockReturnValue(null);
    const streamSpy = vi.spyOn(s.convHub, 'getLastStreamAt').mockReturnValue(null);
    disposables.push(() => {
      actSpy.mockRestore();
      streamSpy.mockRestore();
    });

    const followUpRes = await s.app.request(`/api/conversations/${threadId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OWNER_TOKEN}`,
      },
      body: JSON.stringify({ content: 'turn-2-after-dead-turn' }),
    });
    expect(followUpRes.status).toBe(201);
    releaseFirstPrompt();

    try {
      await waitFor(() => {
        const t = s.db
          .select({ activeRun: chiefThread.activeRun })
          .from(chiefThread)
          .where(eq(chiefThread.id, threadId))
          .get();
        const msgs = s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.threadId, threadId))
          .all();
        const hasFollowUpReply = msgs.some(
          (m) => m.role === 'assistant' && JSON.stringify(m.content).includes('answered-turn-2'),
        );
        return t?.activeRun === null && hasFollowUpReply;
      }, 15_000);
    } catch (err) {
      const t = s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get();
      const msgs = s.db
        .select({ id: chiefMessage.id, role: chiefMessage.role, content: chiefMessage.content })
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all();
      const inputs = s.db
        .select({
          id: coordinatorInput.id,
          kind: coordinatorInput.kind,
          state: coordinatorInput.state,
          stepId: coordinatorInput.stepId,
        })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all();
      throw new Error(
        `${String(err)} | activeRun=${JSON.stringify(t?.activeRun)} | prompts=${JSON.stringify(fake.prompts)} | inputs=${JSON.stringify(inputs)} | msgs=${JSON.stringify(msgs)} | logs=${JSON.stringify(coordinatorErrors)}`,
      );
    }
    await coordinator.idle();

    expect(fake.prompts.some((p) => p.includes('turn-2-after-dead-turn'))).toBe(true);

    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-stop-${firstBody.message.id}`))
        .get(),
    ).toBeDefined();
    expect(
      s.db
        .select({ state: coordinatorInput.state })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all()
        .every((row) => row.state !== 'pending'),
    ).toBe(true);
  });

  test('POST /stop self-heals a claimed dead turn when supervisor has no live turn', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const fake = createFakeOarRuntime();
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    s.ctx.oarCoordinatorSupervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      machineHub: s.machineHub,
      hub: s.hub,
      convHub: s.convHub,
      box: s.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      logger: { info: () => {}, warn: () => {} },
    });

    const threadId = seedChiefThread(s, 's278-stop-dead-claimed');
    const stepId = newRecordId();
    s.db
      .insert(coordinatorInput)
      .values({
        id: stepId,
        threadId,
        stepId,
        kind: 'initial',
        ownerMessageIds: [stepId],
        content: 'dead-claimed-step',
        conversationId: 'conv-dead-stop',
        state: 'consumed',
        attempt: 1,
        entryId: 'entry-dead-stop',
        successorStepId: null,
        createdAt: nowMs() - 60_000,
      })
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId, claimedAt: nowMs() - 60_000 } })
      .where(eq(chiefThread.id, threadId))
      .run();

    const res = await s.app.request(`/api/teams/${s.team.id}/chief/threads/${threadId}/stop`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OWNER_TOKEN}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(
      s.db
        .select({ activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(eq(chiefThread.id, threadId))
        .get()?.activeRun,
    ).toBeNull();
  });

  test('startCoordinator startup recovery disposes orphaned active/opening/stopping coordinator sessions without touching worker sessions (s213)', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'coordinator');
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const now = nowMs();

    const tActive = seedChiefThread(s, 's213-orphan-active');
    const tOpening = seedChiefThread(s, 's213-orphan-opening');
    const tStopping = seedChiefThread(s, 's213-orphan-stopping');
    const tIdle = seedChiefThread(s, 's213-warm-idle');

    s.db
      .insert(session)
      .values([
        {
          id: 'coord-sess-active',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'pi',
          runtimeSessionId: 'native-active',
          parentChiefThreadId: tActive,
          dispatchClientMessageId: tActive,
          status: 'active',
          runEpoch: 3,
          nextGlobalSeq: 5,
          epochCursors: { '3': 2 },
          checkpointEveryRecords: 1000,
          createdAt: now - 30_000,
          updatedAt: now - 10_000,
        },
        {
          id: 'coord-sess-opening',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'pi',
          runtimeSessionId: null,
          parentChiefThreadId: tOpening,
          dispatchClientMessageId: tOpening,
          status: 'opening',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now - 20_000,
          updatedAt: now - 10_000,
        },
        {
          id: 'coord-sess-stopping',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'pi',
          runtimeSessionId: 'native-stopping',
          parentChiefThreadId: tStopping,
          dispatchClientMessageId: tStopping,
          status: 'stopping',
          runEpoch: 2,
          nextGlobalSeq: 3,
          epochCursors: { '2': 1 },
          checkpointEveryRecords: 1000,
          createdAt: now - 20_000,
          updatedAt: now - 10_000,
        },
        {
          id: 'coord-sess-warm-idle',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'pi',
          runtimeSessionId: 'native-idle',
          parentChiefThreadId: tIdle,
          dispatchClientMessageId: tIdle,
          status: 'warm_idle',
          runEpoch: 1,
          nextGlobalSeq: 2,
          epochCursors: { '1': 0 },
          checkpointEveryRecords: 1000,
          createdAt: now - 20_000,
          updatedAt: now - 10_000,
        },
        {
          id: 'worker-sess-active',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'pi',
          runtimeSessionId: 'native-worker',
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 2,
          epochCursors: { '1': 0 },
          checkpointEveryRecords: 1000,
          createdAt: now - 20_000,
          updatedAt: now - 10_000,
        },
      ])
      .run();

    lifecycleStore.save({
      sessionId: 'coord-sess-active',
      nativeSessionId: 'native-active',
      runEpoch: 3,
      lastAckedGlobalSeq: 4,
      nextOarSeq: 3,
      phase: 'active',
    });

    const fake = createFakeOarRuntime();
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
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: streamsDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    const statusOf = (id: string) =>
      s.db.select({ status: session.status }).from(session).where(eq(session.id, id)).get()?.status;

    expect(statusOf('coord-sess-active')).toBe('disposed');
    expect(statusOf('coord-sess-opening')).toBe('disposed');
    expect(statusOf('coord-sess-stopping')).toBe('disposed');
    expect(statusOf('coord-sess-warm-idle')).toBe('warm_idle');
    expect(statusOf('worker-sess-active')).toBe('active');
    expect(lifecycleStore.load('coord-sess-active')?.phase).toBe('disposed');
    expect(lifecycleStore.load('coord-sess-active')?.runEpoch).toBe(3);
  });
});
