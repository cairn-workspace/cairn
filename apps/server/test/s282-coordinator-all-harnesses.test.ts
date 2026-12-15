import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  InstallationSnapshot,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { backgroundModelRoute } from '../src/coordinator/credentials.js';
import { startCoordinator } from '../src/coordinator/index.js';
import { chief, chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { sendChiefMessage } from '../src/services/chief.js';
import { setCoordinatorInServer, setCoordinatorWake } from '../src/services/coordinator-context.js';
import { coordinatorTurnRow } from '../src/services/coordinator-inputs.js';
import { coordinatorRoute, coordinatorRouteVerdict } from '../src/services/coordinator-route.js';
import { claimPendingChiefStep, serverTurnModel } from '../src/services/coordinator-steps.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { createProvider } from '../src/services/providers.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  setCoordinatorWake(() => {});
  setCoordinatorInServer(false);
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function createThread(s: TestServer, threadId = 'thread-s282') {
  const createdAt = nowMs();
  const chiefId = `chief-${s.user.id}-${s.team.id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt,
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
      title: 'S282 Test Thread',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
  return threadId;
}

function seedCoordinatorRule(s: TestServer, provider: string, modelId: string) {
  seedRoute(s, 'coordinator', { provider, modelId });
}

function seedAnthropicProvider(s: TestServer) {
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId: 'anthropic',
        label: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        apiKey: 'sk-ant-test-key',
        models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }],
      },
      createdBy: s.user.id,
    },
  );
}

interface RecordedRuntime {
  readonly runtime: Runtime;
  readonly opened: SessionOptions[];
}

function makeScriptedRuntime(
  id: string,
  opts: {
    readonly missing?: boolean;
    readonly replyText?: string;
  } = {},
): RecordedRuntime {
  const opened: SessionOptions[] = [];
  let sessions = 0;
  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id,
    async installation(): Promise<InstallationSnapshot> {
      if (opts.missing) {
        return { kind: 'not_found' };
      }
      return { kind: 'available', via: 'executable', command: `/bin/fake-${id}`, version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      opened.push(options);
      sessions += 1;
      const sessionId = `native-${id}-${sessions}`;
      const observers = new Set<(record: object) => void>();
      let seq = 0;
      const emit = (events: unknown[]) => {
        for (const observer of observers) {
          observer({
            kind: 'frame',
            seq: seq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: { type: 'assistant', events },
          });
        }
      };
      const fakeSession = {
        id: sessionId,
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(_input: string) {
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: opts.replyText ?? `reply-from-${id}` },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return { kind: 'accepted' };
        },
        async deliver() {
          return { landed: 'queued', inputId: 'x', result: { kind: 'accepted' } };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
      return fakeSession as never;
    },
  };
  return { runtime, opened };
}

function makeAllHarnessOverrides(
  overrides: Partial<Record<OarManagedHarnessRuntime, Runtime>> = {},
) {
  const recorded = new Map<OarManagedHarnessRuntime, RecordedRuntime>();
  const map: Partial<Record<OarManagedHarnessRuntime, Runtime>> = {};
  for (const descriptor of OAR_MANAGED_HARNESSES) {
    const harness = descriptor.id as OarManagedHarnessRuntime;
    if (overrides[harness] !== undefined) {
      map[harness] = overrides[harness];
      continue;
    }
    const r = makeScriptedRuntime(harness);
    recorded.set(harness, r);
    map[harness] = r.runtime;
  }
  return { map, recorded };
}

const silentLogger = pino({ level: 'silent' });

describe('s282: Coordinator removes pi-only claim gate across all 24 OAR harnesses', () => {
  test('all 24 OAR_MANAGED_HARNESSES (and claude-code alias) pass coordinatorRoute, serverTurnModel, claimPendingChiefStep, and backgroundModelRoute', () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    setCoordinatorInServer(true);
    seedAnthropicProvider(s);
    const threadId = createThread(s);

    const cases: Array<{ provider: string; modelId: string }> = [
      ...OAR_MANAGED_HARNESSES.map((descriptor) => {
        const harness = descriptor.id as OarManagedHarnessRuntime;
        return {
          provider: harness === 'pi' ? 'anthropic' : harness,
          modelId: harness === 'pi' ? 'claude-sonnet-5-5' : `${harness}-default-model`,
        };
      }),
      { provider: 'claude-code', modelId: 'claude-sonnet-5-5' },
    ];

    for (const { provider, modelId } of cases) {
      seedCoordinatorRule(s, provider, modelId);

      const verdict = coordinatorRouteVerdict(s.db, s.team.id, null, threadId);
      expect(verdict, `verdict for ${provider}`).not.toBeNull();
      expect(verdict && 'rule' in verdict, `verdict.rule for ${provider}`).toBe(true);

      const route = coordinatorRoute(s.db, s.team.id, null, threadId);
      expect(route, `route for ${provider}`).toMatchObject({ provider, modelId });

      const inputId = `input-${provider}-${nowMs()}`;
      s.db
        .insert(coordinatorInput)
        .values({
          id: inputId,
          threadId,
          stepId: inputId,
          kind: 'initial',
          ownerMessageIds: [],
          content: `hello ${provider}`,
          state: 'pending',
          attempt: 1,
          createdAt: nowMs(),
        })
        .run();
      const inputRow = s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.id, inputId))
        .get()!;
      const stepRow = coordinatorTurnRow(inputRow, { projectId: null });

      const turnModel = serverTurnModel(s.db, s.team.id, stepRow);
      expect(turnModel, `serverTurnModel for ${provider}`).toMatchObject({ provider, modelId });

      const claimed = claimPendingChiefStep(s.db, stepRow, {
        machineId: null,
        model: turnModel,
        mcpGrant: [],
      });
      expect(claimed, `claimPendingChiefStep for ${provider}`).not.toBeNull();
      expect(claimed?.status).toBe('claimed');

      const bg = backgroundModelRoute({ db: s.db, box: s.secretBox }, s.team.id, null);
      if (provider === 'anthropic') {
        expect(bg?.kind).toBe('http');
      } else {
        expect(bg).toEqual({ kind: 'turn', provider, modelId });
      }
    }
  });

  test.each([
    {
      harness: 'antigravity' as const,
      provider: 'antigravity',
      modelId: 'gemini-4-neon',
      expectedModel: 'gemini-4-neon',
    },
    { harness: 'devin' as const, provider: 'devin', modelId: 'devin-1', expectedModel: 'devin-1' },
    {
      harness: 'codex' as const,
      provider: 'codex',
      modelId: 'gpt-5-codex',
      expectedModel: 'gpt-5-codex',
    },
    {
      harness: 'claude' as const,
      provider: 'claude',
      modelId: 'claude-opus-4-6',
      expectedModel: 'claude-opus-4-6',
    },
    {
      harness: 'opencode' as const,
      provider: 'opencode',
      modelId: 'opencode-pro',
      expectedModel: 'opencode-pro',
    },
    {
      harness: 'pi' as const,
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      expectedModel: 'anthropic/claude-sonnet-5-5',
    },
  ])(
    'startCoordinator claims & executes end-to-end on $harness ($provider/$modelId)',
    async ({ harness, provider, modelId, expectedModel }) => {
      const s = bootServer({ claimHoldMs: 100 });
      disposables.push(() => s.dispose());
      setCoordinatorInServer(true);
      if (provider === 'anthropic') seedAnthropicProvider(s);
      seedCoordinatorRule(s, provider, modelId);

      const threadId = createThread(s, `thread-${harness}`);
      const { map, recorded } = makeAllHarnessOverrides();
      const oarRegistry = createCoordinatorRuntimeRegistry({ overrides: map });
      const dir = makeTestTempDir(`s282-coord-${harness}`);
      disposables.push(() => rmSync(dir, { recursive: true, force: true }));

      const coordinator = startCoordinator({
        machine: {
          db: s.db,
          box: s.secretBox,
          hub: s.hub,
          user: s.user,
          machineHub: s.machineHub,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
          dataDir: dir,
        },
        storageDir: join(dir, 'streams'),
        logger: silentLogger,
        oarRegistry,
        disableAutoSuggestions: true,
        tickMs: 60_000,
      });
      disposables.push(() => coordinator.close());
      setCoordinatorWake(coordinator.wake);

      sendChiefMessage(
        {
          db: s.db,
          hub: s.hub,
          user: s.user,
        },
        s.team.id,
        { threadId, content: `run on ${harness}` },
      );

      await coordinator.idle();

      const runtimeRec = recorded.get(harness)!;
      expect(runtimeRec.opened.length).toBe(1);
      expect(runtimeRec.opened[0]?.model).toBe(expectedModel);

      const messages = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all();
      const assistant = messages.find((m) => m.role === 'assistant');
      expect(assistant).toBeDefined();
      expect(JSON.stringify(assistant?.content)).toContain(`reply-from-${harness}`);

      const inputs = s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all();
      expect(inputs.every((i) => i.state === 'consumed')).toBe(true);
    },
  );

  test('unavailable OAR runtime fails immediately with visible chief_turn_error instead of spinning in pending', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    setCoordinatorInServer(true);
    seedCoordinatorRule(s, 'antigravity', 'gemini-4-neon');

    const threadId = createThread(s, 'thread-missing-runtime');
    const missingAntigravity = makeScriptedRuntime('antigravity', { missing: true });
    const { map } = makeAllHarnessOverrides({ antigravity: missingAntigravity.runtime });
    const oarRegistry = createCoordinatorRuntimeRegistry({ overrides: map });
    const dir = makeTestTempDir('s282-coord-missing');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry,
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    sendChiefMessage(
      {
        db: s.db,
        hub: s.hub,
        user: s.user,
      },
      s.team.id,
      { threadId, content: 'hello missing runtime' },
    );

    await coordinator.idle();

    const messages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    const errMsg = messages.find(
      (m) => m.role === 'system' && JSON.stringify(m.content).includes('chief_turn_error'),
    );
    expect(errMsg).toBeDefined();
    expect(JSON.stringify(errMsg?.content)).toContain('unavailable');

    const inputs = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(inputs.some((i) => i.state === 'pending')).toBe(false);
  });

  test('unconfigured coordinator provider fails immediately with visible chief_turn_error instead of spinning in pending', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    setCoordinatorInServer(true);

    const threadId = createThread(s, 'thread-unconfigured');
    const { map } = makeAllHarnessOverrides();
    const oarRegistry = createCoordinatorRuntimeRegistry({ overrides: map });
    const dir = makeTestTempDir('s282-coord-unconfigured');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry,
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    const inputId = `input-unconfigured-${nowMs()}`;
    s.db
      .insert(coordinatorInput)
      .values({
        id: inputId,
        threadId,
        stepId: inputId,
        kind: 'initial',
        ownerMessageIds: [],
        content: 'hello unconfigured',
        state: 'pending',
        attempt: 1,
        createdAt: nowMs(),
      })
      .run();
    coordinator.wake(threadId);

    await coordinator.idle();

    const messages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all();
    const errMsg = messages.find(
      (m) => m.role === 'system' && JSON.stringify(m.content).includes('chief_turn_error'),
    );
    expect(errMsg).toBeDefined();

    const inputs = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(inputs.some((i) => i.state === 'pending')).toBe(false);
  });

  test('switching a thread coordinator rule from pi to antigravity disposes the pi session and executes on antigravity', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    setCoordinatorInServer(true);
    seedAnthropicProvider(s);
    seedCoordinatorRule(s, 'anthropic', 'claude-sonnet-5-5');

    const threadId = createThread(s, 'thread-switch-runtime');
    const { map, recorded } = makeAllHarnessOverrides();
    const oarRegistry = createCoordinatorRuntimeRegistry({ overrides: map });
    const dir = makeTestTempDir('s282-coord-switch');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry,
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
      threadId,
      content: 'turn 1 on pi',
    });
    await coordinator.idle();
    expect(recorded.get('pi')!.opened.length).toBe(1);
    expect(recorded.get('antigravity')!.opened.length).toBe(0);

    seedCoordinatorRule(s, 'antigravity', 'gemini-4-neon');
    sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
      threadId,
      content: 'turn 2 on antigravity',
    });
    await coordinator.idle();
    expect(recorded.get('antigravity')!.opened.length).toBe(1);
    expect(recorded.get('antigravity')!.opened[0]?.model).toBe('gemini-4-neon');

    const assistantMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((m) => m.role === 'assistant');
    expect(assistantMessages.length).toBe(2);
    expect(JSON.stringify(assistantMessages[1]?.content)).toContain('reply-from-antigravity');
  });
});
