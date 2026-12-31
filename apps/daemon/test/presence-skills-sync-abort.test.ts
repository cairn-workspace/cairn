import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPresenceController } from '../src/engine/machine-oar-runner/presence.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import { WorkspaceManager } from '../src/workspace/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'cairn-presence-sync-abort-'));
  tempDirs.push(root);
  const home = join(root, 'home');
  const workspacesDir = join(root, 'workspaces');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  return { home, paths: statePaths(home, workspacesDir) };
}

function makeController(opts: {
  signal: AbortSignal;
  syncSkillsAndMcp: (body: unknown, signal?: AbortSignal) => Promise<unknown>;
  onMachineLog: (line: string) => void;
  recordPresenceResult?: (ok: boolean) => void;
}) {
  const { home, paths } = createTempEnv();
  const baseLogger = createDaemonLogger({});
  const logger = {
    ...baseLogger,
    machine: (message: string) => {
      opts.onMachineLog(message);
    },
  };
  const client = {
    presence: vi.fn(async () => ({ ok: true, syncRevision: 1 })),
    syncSkillsAndMcp: vi.fn(opts.syncSkillsAndMcp),
  } as never;

  const controller = createPresenceController({
    paths,
    skillsSyncHomeDir: home,
    logger,
    signal: opts.signal,
    release: {
      version: '0.1.0',
      autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
    },
    probeCapabilities: async () => ({ runtimes: [] }),
    machineTools: { list: () => [] } as never,
    desktop: { refresh: async () => ({ ready: false }) } as never,
    accountProber: {
      probe: async () => undefined,
      markDirty: () => {},
    } as never,
    client,
    machineId: 'm-1',
    diskGuard: {
      check: async () => ({ freeMb: 10_000, status: 'ok' }),
    } as never,
    reclaimOnHeartbeat: async () => 0,
    listCachedProjectIds: () => [],
    workspaces: new WorkspaceManager({ logger }),
    activeSessionIds: new Set(),
    ...(opts.recordPresenceResult
      ? {
          selfUpdate: {
            updater: {
              markBooted: () => {},
              recordPresenceResult: opts.recordPresenceResult,
              notifyUpdateAvailable: async () => {},
            },
          } as never,
        }
      : {}),
  });

  return { controller };
}

describe('presence skills/mcp sync abort handling (#8835)', () => {
  it('suppresses skills/mcp sync failed log when runner signal aborts mid-sync', async () => {
    const logs: string[] = [];
    const presenceResults: boolean[] = [];
    const ac = new AbortController();
    let startedSync!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      startedSync = resolve;
    });

    const { controller } = makeController({
      signal: ac.signal,
      onMachineLog: (line) => logs.push(line),
      recordPresenceResult: (ok) => presenceResults.push(ok),
      syncSkillsAndMcp: (_body, signal) =>
        new Promise((_resolve, reject) => {
          startedSync();
          const onAbort = () =>
            reject(new DOMException('This operation was aborted', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    try {
      controller.handleHello('conn-1');
      const pending = controller.sendPresence('conn-1');
      await syncStarted;
      ac.abort();
      await pending;

      expect(logs.some((line) => line.includes('skills/mcp sync failed'))).toBe(false);
      expect(presenceResults).toEqual([]);
    } finally {
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });

  it('suppresses skills/mcp sync failed log when abortInFlightPresence cancels mid-sync', async () => {
    const logs: string[] = [];
    const ac = new AbortController();
    let startedSync!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      startedSync = resolve;
    });

    const { controller } = makeController({
      signal: ac.signal,
      onMachineLog: (line) => logs.push(line),
      syncSkillsAndMcp: (_body, signal) =>
        new Promise((_resolve, reject) => {
          startedSync();
          const onAbort = () =>
            reject(new DOMException('This operation was aborted', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    try {
      controller.handleHello('conn-1');
      const pending = controller.sendPresence('conn-1');
      await syncStarted;
      controller.abortInFlightPresence();
      await pending;

      expect(logs.some((line) => line.includes('skills/mcp sync failed'))).toBe(false);
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });

  it('still logs genuine non-abort skills/mcp sync errors while connection is active', async () => {
    const logs: string[] = [];
    const ac = new AbortController();

    const { controller } = makeController({
      signal: ac.signal,
      onMachineLog: (line) => logs.push(line),
      syncSkillsAndMcp: async () => {
        throw new Error('HTTP 503 service unavailable');
      },
    });

    try {
      controller.handleHello('conn-1');
      await controller.flushPresence();

      expect(logs).toContain('skills/mcp sync failed: HTTP 503 service unavailable');
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });
});
