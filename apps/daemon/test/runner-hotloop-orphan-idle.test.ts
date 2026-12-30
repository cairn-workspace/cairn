import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENV_VARS } from '@cairn/shared';
import { watchParentProcess } from '@cairn/shared/parent-watch';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runForeground } from '../src/cli.js';
import type { OarMachineRunnerHandle } from '../src/engine/machine-oar-runner.js';
import {
  productionOarLifecycleOptions,
  resolveIdleSessionTimeoutMs,
} from '../src/engine/oar/lifecycle-store.js';
import { OarWorkerSessionDispatcher } from '../src/engine/oar/worker-stream-dispatcher.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('watchParentProcess orphan detection', () => {
  it('fires onDead when process.ppid reparents to 1 even if isAlive still reports true', () => {
    let currentPpid = 4242;
    const onDead = vi.fn();
    vi.useFakeTimers();
    try {
      const stop = (
        watchParentProcess as unknown as (opts: {
          pid: number;
          onDead: () => void;
          intervalMs?: number;
          isAlive?: (pid: number) => boolean;
          getPpid?: () => number;
        }) => () => void
      )({
        pid: 4242,
        intervalMs: 100,
        isAlive: () => true,
        getPpid: () => currentPpid,
        onDead,
      });

      expect(onDead).not.toHaveBeenCalled();
      currentPpid = 1;
      vi.advanceTimersByTime(150);
      expect(onDead).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runForeground bounded parent-death shutdown', () => {
  it('forces exit after bounded shutdown timeout when parent dies and runner.dispose hangs', async () => {
    const home = makeTempDir('cairn-orphan-home-');
    const prevHome = process.env[ENV_VARS.home];
    const prevParent = process.env[ENV_VARS.parentPid];
    process.env[ENV_VARS.home] = home;
    process.env[ENV_VARS.parentPid] = '999999';

    let resolveWatchParent!: (onDead: () => void) => void;
    const watchParentRegistered = new Promise<() => void>((resolve) => {
      resolveWatchParent = resolve;
    });
    let resolveRunnerConnected!: () => void;
    const runnerConnected = new Promise<void>((resolve) => {
      resolveRunnerConnected = resolve;
    });
    const disposeCalls: unknown[] = [];
    const exitCodes: number[] = [];

    try {
      const runnerPromise = runForeground({ foreground: true, managedByDesktop: true }, {
        lockWaitMs: 500,
        shutdownTimeoutMs: 50,
        watchParent: (opts: { pid: number; onDead: () => void }) => {
          resolveWatchParent(opts.onDead);
          return () => {};
        },
        exitProcess: (code: number) => {
          exitCodes.push(code);
        },
        connectRunner: async () => {
          resolveRunnerConnected();
          return {
            machineId: 'machine-orphan-test',
            stream: {} as OarMachineRunnerHandle['stream'],
            done: new Promise<void>(() => {}),
            selfUpdateExitCode: null,
            dispose: (...args: unknown[]) => {
              disposeCalls.push(args);
              return new Promise<void>(() => {});
            },
          } as unknown as OarMachineRunnerHandle;
        },
      } as Parameters<typeof runForeground>[1]);

      const triggerParentDead = await Promise.race([
        Promise.all([watchParentRegistered, runnerConnected]).then(([onDead]) => onDead),
        runnerPromise.then(() => {
          throw new Error(
            'runForeground exited before registering watchParent and connecting runner',
          );
        }),
      ]);
      expect(triggerParentDead).toBeDefined();
      triggerParentDead();

      await runnerPromise;
      expect(disposeCalls.length).toBe(1);
      expect(exitCodes).toEqual([1]);
    } finally {
      if (prevHome === undefined) delete process.env[ENV_VARS.home];
      else process.env[ENV_VARS.home] = prevHome;
      if (prevParent === undefined) delete process.env[ENV_VARS.parentPid];
      else process.env[ENV_VARS.parentPid] = prevParent;
    }
  });
});

describe('configurable idle-session timeout and dispatcher reclamation', () => {
  it('resolves CAIRN_IDLE_SESSION_TIMEOUT_MS and wires keepaliveTtlMs in productionOarLifecycleOptions', () => {
    expect(resolveIdleSessionTimeoutMs({})).toBe(5 * 60 * 1000);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '45000' })).toBe(45_000);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: '0' })).toBe(0);
    expect(resolveIdleSessionTimeoutMs({ CAIRN_IDLE_SESSION_TIMEOUT_MS: 'invalid' })).toBe(
      5 * 60 * 1000,
    );

    const home = makeTempDir('cairn-idle-ttl-');
    const lifecycleOpts = productionOarLifecycleOptions(home, { keepaliveTtlMs: 12_345 });
    expect(lifecycleOpts.keepaliveTtlMs).toBe(12_345);
  });

  it('reclaimIdleSessions disposes warm-idle sessions without interrupting active turns', async () => {
    const disposedIds: string[] = [];
    const activeResolvers = new Map<string, () => void>();
    let resolveBothAttached!: () => void;
    const bothAttached = new Promise<void>((resolve) => {
      resolveBothAttached = resolve;
    });

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({}),
      runSession: async (input, opts) => {
        if (input.sessionId === 'sess-warm') {
          opts.control?.setWarmIdle(true);
        }
        await new Promise<void>((resolve) => {
          activeResolvers.set(input.sessionId, resolve);
          if (activeResolvers.size === 2) resolveBothAttached();
          opts.control?.attach({
            id: `native-${input.sessionId}`,
            rawEvents: () => () => {},
            prompt: async () => ({ kind: 'accepted' }),
            deliver: async () => ({
              landed: 'prompted',
              inputId: 'in-1',
              result: { kind: 'accepted' },
            }),
            abort: async () => {
              resolve();
              return { kind: 'accepted' };
            },
            dispose: async () => {
              disposedIds.push(input.sessionId);
              resolve();
            },
          });
        });
        return {
          status: 'completed',
          runtimeSessionId: `native-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    });

    dispatcher.enqueue({
      type: 'oar.worker.start',
      sessionId: 'sess-warm',
      runEpoch: 1,
      prompt: 'hi',
    } as never);
    dispatcher.enqueue({
      type: 'oar.worker.start',
      sessionId: 'sess-active',
      runEpoch: 1,
      prompt: 'work',
    } as never);

    await bothAttached;

    const reclaimed = await (
      dispatcher as unknown as {
        reclaimIdleSessions: (opts?: { maxIdleMs?: number; now?: number }) => Promise<number>;
      }
    ).reclaimIdleSessions();
    expect(reclaimed).toBe(1);
    expect(disposedIds).toEqual(['sess-warm']);
    expect(dispatcher.inFlightCount).toBe(1);

    await (
      dispatcher as unknown as { dispose: (opts?: { force?: boolean }) => Promise<void> }
    ).dispose({ force: true });
    expect(disposedIds).toContain('sess-active');
  });
});
