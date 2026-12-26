import { join } from 'node:path';
import {
  type AvailableInstallation,
  type Runtime,
  RuntimeFailureError,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function fakeRuntime(nativeSessionId: string): Runtime {
  return {
    id: 'antigravity',
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, _options: SessionOptions) {
      return {
        id: nativeSessionId,
        rawEvents: () => () => {},
        async prompt() {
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
    },
  } as unknown as Runtime;
}

describe('openCoordinatorOarSession resume fallback for RuntimeFailureError', () => {
  test('recovers via cold open when reopenSession rejects with runtime_exited', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-runtime-exited',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'native-old-exited',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
      cleanupPending: false,
    });
    const reopenSession = vi.fn(async (_nativeSessionId: string) => {
      throw new RuntimeFailureError(
        'runtime_exited',
        'The Antigravity process serving this session exited unexpectedly',
      );
    });

    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      registry: createCoordinatorRuntimeRegistry({
        overrides: { antigravity: fakeRuntime('native-fresh-after-exit') },
      }),
      store,
      lifecycleStore,
      cwd: s.dataDir,
      reopenSession,
    });
    disposables.push(() => live.dispose());

    expect(reopenSession).toHaveBeenCalledTimes(1);
    expect(reopenSession.mock.calls[0]?.[0]).toBe('native-old-exited');
    expect(live.recoveredFreshNative).toBe(true);
    expect(live.runtimeSessionId).toBe('native-fresh-after-exit');
    expect(lifecycleStore.load(created.session.id)?.nativeSessionId).toBe(
      'native-fresh-after-exit',
    );
  });

  test('does not cold-open when reopenSession rejects with auth failure', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-auth-fail',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'native-old-auth',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
      cleanupPending: false,
    });
    const reopenSession = vi.fn(async () => {
      throw new RuntimeFailureError('auth', 'token expired');
    });

    await expect(
      openCoordinatorOarSession({
        sessionId: created.session.id,
        runtime: 'antigravity',
        registry: createCoordinatorRuntimeRegistry({
          overrides: { antigravity: fakeRuntime('native-should-not-open') },
        }),
        store,
        lifecycleStore,
        cwd: s.dataDir,
        reopenSession,
      }),
    ).rejects.toThrow('token expired');
    expect(reopenSession).toHaveBeenCalledTimes(1);
  });
});
