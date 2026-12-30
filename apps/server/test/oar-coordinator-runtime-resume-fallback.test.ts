import { connect } from 'node:net';
import { join } from 'node:path';
import {
  type AvailableInstallation,
  buildHostToolsBridgeMcpServer,
  HostToolsUnavailableError,
  type Runtime,
  RuntimeFailureError,
  type SessionOptions,
  startHostToolsBridge,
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

function fakeRuntime(
  nativeSessionId: string,
  onOpen?: () => Promise<void> | void,
  onDispose?: () => void,
  opts?: { id?: string; omitInstallation?: boolean },
): Runtime {
  return {
    id: opts?.id ?? 'antigravity',
    ...(opts?.omitInstallation
      ? {}
      : {
          async installation() {
            return {
              kind: 'available',
              via: 'executable',
              command: '/bin/fake',
              version: '1.0.0',
            };
          },
        }),
    async session(_installation: AvailableInstallation, _options: SessionOptions) {
      await onOpen?.();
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
        async dispose() {
          onDispose?.();
        },
      };
    },
  } as unknown as Runtime;
}

async function performToolsListHandshake(socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = '';
    socket.once('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id === 1) {
          socket.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
          );
          socket.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
          );
        } else if (msg.id === 2) {
          socket.destroy();
          resolve();
          return;
        }
      }
    });
    socket.once('connect', () => {
      socket.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        })}\n`,
      );
    });
  });
}

describe('openCoordinatorOarSession resume fallback & #8070 host-tools readiness reuse', () => {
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

  test('direct_resume succeeds on retry when second attempt completes tools/list readiness', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-retry-ok',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'native-retry-ok',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
      cleanupPending: false,
    });
    const bridge = await startHostToolsBridge({
      directory: join(s.dataDir, 'host-tools'),
      sessionId: created.session.id,
      serverName: 'cairn',
      tools: [],
    });
    disposables.push(() => bridge.close());

    let disposedCount = 0;
    const reopenSession = vi.fn(async (nativeSessionId: string) => {
      if (reopenSession.mock.calls.length === 2) {
        await performToolsListHandshake(bridge.socketPath);
      }
      return {
        id: nativeSessionId,
        rawEvents: () => () => {},
        async prompt() {
          return { kind: 'accepted' as const };
        },
        async deliver() {
          return { landed: 'queued' as const, inputId: 'x', result: { kind: 'accepted' as const } };
        },
        async abort() {
          return { kind: 'accepted' as const };
        },
        async dispose() {
          disposedCount += 1;
        },
      };
    });

    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      registry: createCoordinatorRuntimeRegistry({
        overrides: { antigravity: fakeRuntime('unused-fresh') },
      }),
      store,
      lifecycleStore,
      cwd: s.dataDir,
      hostToolsBridge: bridge,
      verifyHostToolsHandshake: true,
      reopenSession,
    });
    disposables.push(() => live.dispose());

    expect(reopenSession).toHaveBeenCalledTimes(2);
    expect(disposedCount).toBe(1);
    expect(live.recoveredFreshNative).toBeUndefined();
    expect(live.runtimeSessionId).toBe('native-retry-ok');
  });

  test('falls back to fresh open when direct_resume exhausts host-tools readiness retries', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-mcp-handshake',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'native-old-no-mcp',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
      cleanupPending: false,
    });
    const bridge = await startHostToolsBridge({
      directory: join(s.dataDir, 'host-tools'),
      sessionId: created.session.id,
      serverName: 'cairn',
      tools: [],
    });
    disposables.push(() => bridge.close());

    let disposedReopens = 0;
    const reopenSession = vi.fn(async (nativeSessionId: string) => ({
      id: nativeSessionId,
      rawEvents: () => () => {},
      async prompt() {
        return { kind: 'accepted' as const };
      },
      async deliver() {
        return { landed: 'queued' as const, inputId: 'x', result: { kind: 'accepted' as const } };
      },
      async abort() {
        return { kind: 'accepted' as const };
      },
      async dispose() {
        disposedReopens += 1;
      },
    }));

    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          antigravity: fakeRuntime('native-fresh-with-mcp', () =>
            performToolsListHandshake(bridge.socketPath),
          ),
        },
      }),
      store,
      lifecycleStore,
      cwd: s.dataDir,
      mcpServers: [
        buildHostToolsBridgeMcpServer({
          runnerCommand: process.execPath,
          socketPath: bridge.socketPath,
          name: 'cairn',
        }),
      ],
      hostToolsBridge: bridge,
      verifyHostToolsHandshake: true,
      reopenSession,
    });
    disposables.push(() => live.dispose());

    expect(reopenSession).toHaveBeenCalledTimes(2);
    expect(disposedReopens).toBe(2);
    expect(live.recoveredFreshNative).toBe(true);
    expect(live.runtimeSessionId).toBe('native-fresh-with-mcp');
    expect(bridge.lastToolsListCompletedAt?.()).not.toBeNull();
  });

  test('fails closed with HostToolsUnavailableError and disposes all crippled sessions when both resume and cold fallback miss readiness', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-fail-closed',
    });
    lifecycleStore.save({
      sessionId: created.session.id,
      nativeSessionId: 'native-old-fail',
      runEpoch: 1,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'disposed',
      cleanupPending: false,
    });
    const bridge = await startHostToolsBridge({
      directory: join(s.dataDir, 'host-tools'),
      sessionId: created.session.id,
      serverName: 'cairn',
      tools: [],
    });
    disposables.push(() => bridge.close());

    let disposedResume = 0;
    let disposedFresh = 0;
    const reopenSession = vi.fn(async (nativeSessionId: string) => ({
      id: nativeSessionId,
      rawEvents: () => () => {},
      async prompt() {
        return { kind: 'accepted' as const };
      },
      async deliver() {
        return { landed: 'queued' as const, inputId: 'x', result: { kind: 'accepted' as const } };
      },
      async abort() {
        return { kind: 'accepted' as const };
      },
      async dispose() {
        disposedResume += 1;
      },
    }));

    await expect(
      openCoordinatorOarSession({
        sessionId: created.session.id,
        runtime: 'antigravity',
        registry: createCoordinatorRuntimeRegistry({
          overrides: {
            antigravity: fakeRuntime('native-fresh-crippled', undefined, () => {
              disposedFresh += 1;
            }),
          },
        }),
        store,
        lifecycleStore,
        cwd: s.dataDir,
        hostToolsBridge: bridge,
        verifyHostToolsHandshake: true,
        reopenSession,
      }),
    ).rejects.toBeInstanceOf(HostToolsUnavailableError);

    expect(reopenSession).toHaveBeenCalledTimes(2);
    expect(disposedResume).toBe(2);
    expect(disposedFresh).toBe(2);
  });

  test('verifies readiness on fresh open and lifecycle reopen', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const created = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'antigravity',
      dispatchClientMessageId: 'thread-agy-fresh-and-reopen',
    });
    const bridge = await startHostToolsBridge({
      directory: join(s.dataDir, 'host-tools'),
      sessionId: created.session.id,
      serverName: 'cairn',
      tools: [],
    });
    disposables.push(() => bridge.close());

    let freshCalls = 0;
    let freshDisposed = 0;
    const reopenSession = vi.fn(async (nativeSessionId: string) => {
      if (reopenSession.mock.calls.length === 2) {
        await performToolsListHandshake(bridge.socketPath);
      }
      return {
        id: nativeSessionId,
        rawEvents: () => () => {},
        async prompt() {
          return { kind: 'accepted' as const };
        },
        async deliver() {
          return { landed: 'queued' as const, inputId: 'x', result: { kind: 'accepted' as const } };
        },
        async abort() {
          return { kind: 'accepted' as const };
        },
        async dispose() {},
      };
    });

    const live = await openCoordinatorOarSession({
      sessionId: created.session.id,
      runtime: 'antigravity',
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          antigravity: fakeRuntime(
            'native-fresh-ok',
            async () => {
              freshCalls += 1;
              if (freshCalls === 2) await performToolsListHandshake(bridge.socketPath);
            },
            () => {
              freshDisposed += 1;
            },
          ),
        },
      }),
      store,
      lifecycleStore,
      cwd: s.dataDir,
      hostToolsBridge: bridge,
      verifyHostToolsHandshake: true,
      reopenSession,
    });
    disposables.push(() => live.dispose());

    expect(freshCalls).toBe(2);
    expect(freshDisposed).toBe(1);

    await live.lifecycle.drain();
    await live.lifecycle.resume();
    expect(reopenSession).toHaveBeenCalledTimes(2);
  });

  test('opens both acp and non-acp runtimes through createOarRuntimeClientFor without installation probe', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });

    for (const runtime of ['acp', 'antigravity'] as const) {
      let opened = 0;
      const created = await store.createSessionIfAbsent({
        teamId: s.team.id,
        kind: 'coordinator',
        runtime,
        dispatchClientMessageId: `probe-less-${runtime}`,
      });
      const live = await openCoordinatorOarSession({
        sessionId: created.session.id,
        runtime,
        registry: createCoordinatorRuntimeRegistry({
          overrides: {
            [runtime]: fakeRuntime(
              `native-${runtime}`,
              () => {
                opened += 1;
              },
              undefined,
              { id: runtime, omitInstallation: true },
            ),
          },
        }),
        store,
        lifecycleStore,
        cwd: s.dataDir,
      });
      disposables.push(() => live.dispose());
      expect(opened).toBe(1);
    }
  });
});
