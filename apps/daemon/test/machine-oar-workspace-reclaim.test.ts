import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceReclaimer } from '../src/engine/machine-oar-runner/workspace-reclaim.js';
import type { MachineClient } from '../src/machine/client.js';
import type { DaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import type { WorkspaceManager } from '../src/workspace/index.js';
import type { WorkspacePortAllocator } from '../src/workspace/port-allocator.js';

const tempDirs: string[] = [];

function makeTempPaths() {
  const home = mkdtempSync(join(tmpdir(), 'cairn-reclaim-'));
  tempDirs.push(home);
  const paths = statePaths(home);
  mkdirSync(paths.workspacesDir, { recursive: true });
  return paths;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeHarness(
  overrides: {
    localIds?: string[];
    cachedProjectIds?: string[];
    reclaimable?: () => Promise<{ conversationIds: string[]; archivedProjectIds?: string[] }>;
    reclaimFinished?: (input: unknown) => Promise<string[]>;
    reclaimArchivedProjectRepos?: (input: unknown) => Promise<string[]>;
    cleanupOrphans?: (input: unknown) => Promise<string[]>;
    activeSessionIds?: Set<string>;
    liveTaskAppIds?: string[];
    stopForWorkspaces?: (ids: readonly string[]) => Promise<void>;
    scriptWatchCwds?: () => string[];
    isServerShutdown?: boolean;
    aborted?: boolean;
  } = {},
) {
  const paths = makeTempPaths();
  const workspaces = {
    listConversationWorkspaces: vi.fn(() => overrides.localIds ?? []),
    listCachedProjectIds: vi.fn(() => overrides.cachedProjectIds ?? []),
    reclaimFinished: vi.fn(overrides.reclaimFinished ?? (async () => [])),
    reclaimArchivedProjectRepos: vi.fn(overrides.reclaimArchivedProjectRepos ?? (async () => [])),
    cleanupOrphans: vi.fn(overrides.cleanupOrphans ?? (async () => [])),
  };
  const client = {
    reclaimableWorkspaces: vi.fn(
      overrides.reclaimable ?? (async () => ({ conversationIds: [], archivedProjectIds: [] })),
    ),
  };
  const logger = { machine: vi.fn() };
  const portAllocator = { release: vi.fn() };
  const taskApps = {
    stopForWorkspaces: vi.fn(overrides.stopForWorkspaces ?? (async () => {})),
    liveSessionIds: vi.fn(() => overrides.liveTaskAppIds ?? []),
  };
  const scriptWatches = overrides.scriptWatchCwds
    ? { activeCwds: vi.fn(overrides.scriptWatchCwds) }
    : undefined;
  const controller = new AbortController();
  if (overrides.aborted) controller.abort();
  const reclaimer = createWorkspaceReclaimer({
    workspaces: workspaces as never as WorkspaceManager,
    paths,
    client: client as never as MachineClient,
    machineId: 'machine-1',
    signal: controller.signal,
    logger: logger as never as DaemonLogger,
    activeSessionIds: overrides.activeSessionIds ?? new Set<string>(),
    portAllocator: portAllocator as never as WorkspacePortAllocator,
    taskApps,
    ...(scriptWatches !== undefined ? { scriptWatches } : {}),
    isServerShutdown: () => overrides.isServerShutdown ?? false,
    measureDisk: () => ({ freeMb: 10_000, totalMb: 100_000 }),
  });
  return { reclaimer, workspaces, client, logger, portAllocator, taskApps, paths };
}

describe('workspace-reclaim', () => {
  it('reclaims finished conversations, archived project repos, and releases ports', async () => {
    const h = makeHarness({
      localIds: ['conv-1', 'conv-2'],
      cachedProjectIds: ['proj-1'],
      reclaimable: async () => ({
        conversationIds: ['conv-1'],
        archivedProjectIds: ['proj-1'],
      }),
      reclaimFinished: async () => ['conv-1'],
      reclaimArchivedProjectRepos: async () => ['proj-1'],
      activeSessionIds: new Set(['conv-2']),
    });

    const removed = await h.reclaimer.reclaimFinishedWorkspaces();

    expect(removed).toBe(2);
    expect(h.taskApps.stopForWorkspaces).toHaveBeenCalledWith(['conv-1']);
    expect(h.portAllocator.release).toHaveBeenCalledWith('conv-1');
    expect(h.workspaces.reclaimArchivedProjectRepos).toHaveBeenCalledTimes(1);
  });

  it('logs sweep failures when active and suppresses logs during shutdown or abort', async () => {
    const activeErr = makeHarness({
      localIds: ['conv-1'],
      reclaimable: async () => {
        throw new Error('server timeout');
      },
    });
    expect(await activeErr.reclaimer.reclaimFinishedWorkspaces()).toBe(0);
    expect(activeErr.logger.machine).toHaveBeenCalledWith(
      'workspace reclaim sweep failed: server timeout',
    );

    const shutdownErr = makeHarness({
      localIds: ['conv-1'],
      isServerShutdown: true,
      reclaimable: async () => {
        throw new Error('closing');
      },
    });
    expect(await shutdownErr.reclaimer.reclaimFinishedWorkspaces()).toBe(0);
    expect(shutdownErr.logger.machine).not.toHaveBeenCalled();
  });

  it('sweeps orphans on includeOrphans/forceOrphanSweep and throttles repeat includeOrphans', async () => {
    const h = makeHarness({
      activeSessionIds: new Set(['active-1']),
      liveTaskAppIds: ['app-1'],
      cleanupOrphans: async () => ['orphan-1'],
    });

    expect(await h.reclaimer.reclaimFinishedWorkspaces({ includeOrphans: true })).toBe(1);
    expect(h.portAllocator.release).toHaveBeenCalledWith('orphan-1');
    expect(h.workspaces.cleanupOrphans).toHaveBeenCalledTimes(1);

    expect(await h.reclaimer.reclaimFinishedWorkspaces({ includeOrphans: true })).toBe(0);
    expect(h.workspaces.cleanupOrphans).toHaveBeenCalledTimes(1);

    expect(await h.reclaimer.reclaimFinishedWorkspaces({ forceOrphanSweep: true })).toBe(1);
    expect(h.workspaces.cleanupOrphans).toHaveBeenCalledTimes(2);
  });

  it('refreshes active sessions and script watches after reclaimableWorkspaces RPC resolves', async () => {
    const activeSessionIds = new Set<string>();
    const watchCwds: string[] = [];
    let workspacesDir = '';
    const h = makeHarness({
      localIds: ['conv-1', 'conv-2', 'conv-3'],
      cachedProjectIds: ['proj-1'],
      activeSessionIds,
      scriptWatchCwds: () => watchCwds,
      reclaimable: async () => {
        activeSessionIds.add('conv-1');
        watchCwds.push(join(workspacesDir, 'conv-2', 'src'));
        return {
          conversationIds: ['conv-1', 'conv-2', 'conv-3'],
          archivedProjectIds: ['proj-1'],
        };
      },
      reclaimFinished: async () => ['conv-3'],
      reclaimArchivedProjectRepos: async () => ['proj-1'],
      cleanupOrphans: async () => [],
    });
    workspacesDir = h.paths.workspacesDir;

    await h.reclaimer.reclaimFinishedWorkspaces({ includeOrphans: true });

    expect(h.taskApps.stopForWorkspaces).toHaveBeenCalledWith(['conv-3']);
    expect(h.workspaces.reclaimFinished).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationIds: ['conv-3'],
        activeConversationIds: expect.arrayContaining(['conv-1', 'conv-2']),
      }),
    );
    expect(h.workspaces.reclaimArchivedProjectRepos).toHaveBeenCalledWith(
      expect.objectContaining({
        archivedProjectIds: ['proj-1'],
        activeConversationIds: expect.arrayContaining(['conv-1', 'conv-2']),
      }),
    );
    expect(h.workspaces.cleanupOrphans).toHaveBeenCalledWith(
      expect.objectContaining({
        activeConversationIds: expect.arrayContaining(['conv-1', 'conv-2']),
      }),
    );
  });

  it('skips cleanup and reclaim if a session activates while stopForWorkspaces is awaiting', async () => {
    const activeSessionIds = new Set<string>();
    const h = makeHarness({
      localIds: ['conv-1'],
      activeSessionIds,
      reclaimable: async () => ({
        conversationIds: ['conv-1'],
        archivedProjectIds: [],
      }),
      stopForWorkspaces: async () => {
        activeSessionIds.add('conv-1');
      },
      reclaimFinished: async () => ['conv-1'],
    });
    const guardDir = join(h.paths.home, 'git-guard', 'sessions', 'conv-1');
    mkdirSync(guardDir, { recursive: true });
    writeFileSync(join(guardDir, 'protect'), '1');

    const removed = await h.reclaimer.reclaimFinishedWorkspaces();

    expect(removed).toBe(0);
    expect(h.workspaces.reclaimFinished).not.toHaveBeenCalled();
    expect(existsSync(guardDir)).toBe(true);
  });

  it('clears base-branch guard directory when reaping orphan workspaces', async () => {
    const h = makeHarness({
      cleanupOrphans: async () => ['orphan-1'],
    });
    const guardDir = join(h.paths.home, 'git-guard', 'sessions', 'orphan-1');
    mkdirSync(guardDir, { recursive: true });
    writeFileSync(join(guardDir, 'protect'), '1');

    expect(await h.reclaimer.reclaimFinishedWorkspaces({ forceOrphanSweep: true })).toBe(1);
    expect(existsSync(guardDir)).toBe(false);
  });
});
