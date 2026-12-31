import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPresenceController } from '../src/engine/machine-oar-runner/presence.js';
import { MachineApiError } from '../src/machine/client.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import type { StdioMcpChecker } from '../src/sync/mcp-checks.js';
import { WorkspaceManager } from '../src/workspace/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'cairn-presence-readiness-'));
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
  mcpChecker?: StdioMcpChecker;
  mcpReadinessGraceMs?: number;
  onBooted: () => void;
  onPresenceResult: (ok: boolean) => void;
}) {
  const { home, paths } = createTempEnv();
  const baseLogger = createDaemonLogger({});
  const logger = { ...baseLogger, machine: () => {} };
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
    accountProber: { probe: async () => undefined, markDirty: () => {} } as never,
    client,
    machineId: 'm-1',
    diskGuard: { check: async () => ({ freeMb: 10_000, status: 'ok' }) } as never,
    reclaimOnHeartbeat: async () => 0,
    listCachedProjectIds: () => [],
    workspaces: new WorkspaceManager({ logger }),
    activeSessionIds: new Set(),
    ...(opts.mcpChecker ? { mcpChecker: opts.mcpChecker } : {}),
    ...(opts.mcpReadinessGraceMs !== undefined
      ? { mcpReadinessGraceMs: opts.mcpReadinessGraceMs }
      : {}),
    selfUpdate: {
      updater: {
        markBooted: opts.onBooted,
        recordPresenceResult: opts.onPresenceResult,
        notifyUpdateAvailable: async () => {},
      },
    } as never,
  } as never);
  return { controller };
}

describe('presence MCP/skills startup readiness gate (#8939)', () => {
  it('does not call markBooted or mark ready for dispatch when initial skills/mcp sync fails', async () => {
    const ac = new AbortController();
    let bootedCalls = 0;
    const presenceResults: boolean[] = [];
    const { controller } = makeController({
      signal: ac.signal,
      onBooted: () => {
        bootedCalls += 1;
      },
      onPresenceResult: (ok) => presenceResults.push(ok),
      syncSkillsAndMcp: async () => {
        throw new Error('HTTP 503 skills sync unavailable');
      },
    });
    try {
      controller.handleHello('conn-1');
      await controller.flushPresence();
      expect(presenceResults.length).toBeGreaterThanOrEqual(1);
      expect(presenceResults.every(Boolean)).toBe(true);
      expect(bootedCalls).toBe(0);
      expect((controller as { isReadyForDispatch?: () => boolean }).isReadyForDispatch?.()).toBe(
        false,
      );
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });

  it('marks booted and ready for dispatch after initial skills/mcp sync recovers on retry', async () => {
    const ac = new AbortController();
    let bootedCalls = 0;
    let allowSync = false;
    const { controller } = makeController({
      signal: ac.signal,
      onBooted: () => {
        bootedCalls += 1;
      },
      onPresenceResult: () => {},
      syncSkillsAndMcp: async () => {
        if (!allowSync) throw new Error('transient 503');
        return { syncRevision: 'rev-1', skills: [], mcpServers: [] };
      },
    });
    try {
      controller.handleHello('conn-1');
      await controller.flushPresence();
      expect(bootedCalls).toBe(0);
      expect(controller.isReadyForDispatch()).toBe(false);
      allowSync = true;
      await controller.sendPresence('conn-1');
      expect(bootedCalls).toBeGreaterThanOrEqual(1);
      expect((controller as { isReadyForDispatch?: () => boolean }).isReadyForDispatch?.()).toBe(
        true,
      );
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });

  it('waits with bounded grace for stalled cold-start MCP tools/list probe before marking booted', async () => {
    const ac = new AbortController();
    let bootedCalls = 0;
    let idleCalled = 0;
    const stalledChecker: StdioMcpChecker = {
      update: () => {},
      unreported: () => [],
      markReported: () => {},
      idle: () => {
        idleCalled += 1;
        return new Promise<void>(() => {});
      },
    };
    const { controller } = makeController({
      signal: ac.signal,
      mcpChecker: stalledChecker,
      mcpReadinessGraceMs: 40,
      onBooted: () => {
        bootedCalls += 1;
      },
      onPresenceResult: () => {},
      syncSkillsAndMcp: async () => ({ syncRevision: 'rev-1', skills: [], mcpServers: [] }),
    });
    try {
      const startedAt = Date.now();
      controller.handleHello('conn-1');
      await controller.flushPresence();
      const elapsed = Date.now() - startedAt;
      expect(idleCalled).toBe(1);
      expect(elapsed).toBeGreaterThanOrEqual(30);
      expect(bootedCalls).toBeGreaterThanOrEqual(1);
      expect(controller.isReadyForDispatch()).toBe(true);
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });

  it('marks booted and ready immediately when server returns 404 for skills/mcp sync', async () => {
    const ac = new AbortController();
    let bootedCalls = 0;
    const { controller } = makeController({
      signal: ac.signal,
      onBooted: () => {
        bootedCalls += 1;
      },
      onPresenceResult: () => {},
      syncSkillsAndMcp: async () => {
        throw new MachineApiError(404, 'not found');
      },
    });
    try {
      controller.handleHello('conn-1');
      await controller.flushPresence();
      expect(bootedCalls).toBeGreaterThanOrEqual(1);
      expect(controller.isReadyForDispatch()).toBe(true);
    } finally {
      ac.abort();
      controller.stopPresenceTimer();
      await controller.closeLanDirect();
    }
  });
});
