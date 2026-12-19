import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  InstallationSnapshot,
  Runtime,
  SessionOptions,
} from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import pino from 'pino';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import { suggestedRepliesRoute } from '../src/services/coordinator/credentials.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/services/coordinator/service.js';
import { createProvider } from '../src/services/providers/providers.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  setCoordinatorWake(() => {});
  for (const dispose of disposables.splice(0)) await dispose();
});

const REPLY =
  'Here is a substantive Coordinator reply with enough characters to suggest follow-ups.';

function createThread(s: TestServer, threadId: string): string {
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
      title: 'Suggested replies route',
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

function seedProvider(s: TestServer, providerId: string, apiKey: string | undefined): void {
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId,
        label: providerId,
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        ...(apiKey !== undefined ? { apiKey } : {}),
        models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }],
      },
      createdBy: s.user.id,
    },
  );
}

function scriptedRuntime(id: string): { runtime: Runtime; opened: SessionOptions[] } {
  const opened: SessionOptions[] = [];
  const base = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...base,
    id,
    async installation(): Promise<InstallationSnapshot> {
      return { kind: 'available', via: 'executable', command: `/bin/fake-${id}`, version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      opened.push(options);
      const sessionId = `native-${id}-${opened.length}`;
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
      return {
        id: sessionId,
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt() {
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: id === 'pi' && opened.length > 1 ? '["Next"]' : REPLY },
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
      } as never;
    },
  };
  return { runtime, opened };
}

async function runChiefTurn(s: TestServer, threadId: string) {
  const recorded = new Map<string, SessionOptions[]>();
  const overrides: Partial<Record<OarManagedHarnessRuntime, Runtime>> = {};
  for (const descriptor of OAR_MANAGED_HARNESSES) {
    const harness = descriptor.id as OarManagedHarnessRuntime;
    const scripted = scriptedRuntime(harness);
    recorded.set(harness, scripted.opened);
    overrides[harness] = scripted.runtime;
  }
  const dir = makeTestTempDir('suggested-replies-route');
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
    logger: pino({ level: 'silent' }),
    oarRegistry: createCoordinatorRuntimeRegistry({ overrides }),
    tickMs: 60_000,
  });
  disposables.push(() => coordinator.close());
  setCoordinatorWake(coordinator.wake);
  sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
    threadId,
    content: 'Summarize what changed in the last deploy please',
  });
  await coordinator.idle();
  return recorded;
}

describe('post-turn suggested replies route', () => {
  test('resolves only a pi model the server holds credentials for', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const deps = { db: s.db, box: s.secretBox };
    seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-hydrogen' });
    expect(
      suggestedRepliesRoute(deps, s.team.id, null, {
        provider: 'antigravity',
        modelId: 'gemini-4-hydrogen',
      }),
    ).toBeNull();
    expect(suggestedRepliesRoute(deps, s.team.id, null, undefined)).toBeNull();

    seedProvider(s, 'openai', undefined);
    expect(
      suggestedRepliesRoute(deps, s.team.id, null, {
        provider: 'openai',
        modelId: 'claude-sonnet-5-5',
      }),
    ).toBeNull();

    seedProvider(s, 'anthropic', 'sk-ant-test-key');
    expect(
      suggestedRepliesRoute(deps, s.team.id, null, {
        provider: 'anthropic',
        modelId: 'claude-sonnet-5-5',
      }),
    ).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    expect(
      suggestedRepliesRoute(deps, s.team.id, null, {
        provider: 'anthropic',
        modelId: 'not-a-configured-model',
      }),
    ).not.toMatchObject({ modelId: 'not-a-configured-model' });
  });

  test('a Chief on a non-pi harness with no pi credentials never starts a suggested-replies turn', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-hydrogen' });
    const recorded = await runChiefTurn(s, createThread(s, 'thread-antigravity'));
    expect(recorded.get('antigravity')?.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recorded.get('pi')).toEqual([]);
  });

  test('a credentialed pi route still generates suggested replies on that model', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    seedProvider(s, 'anthropic', 'sk-ant-test-key');
    seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    const recorded = await runChiefTurn(s, createThread(s, 'thread-pi'));
    await vi.waitFor(() => expect(recorded.get('pi')?.length).toBe(2));
    const suggestion = recorded.get('pi')?.[1];
    expect(suggestion?.model).toBe('anthropic/claude-sonnet-5-5');
    expect(suggestion?.env?.PI_CODING_AGENT_DIR).toBeTruthy();
  });
});
