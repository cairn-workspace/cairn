import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPresenceController,
  DEFAULT_CLEANUP_PROBE_TTL_MS,
} from '../src/engine/machine-oar-runner/presence.js';
import type { CachedAccountProber } from '../src/engine/machine-oar-runner/types.js';
import type { MachineClient } from '../src/machine/client.js';
import type { DesktopController } from '../src/machine/desktop/desktop-stream.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import type { MachineToolService } from '../src/machine/tools/service.js';
import type { WorkspaceDiskGuard } from '../src/workspace/disk.js';
import { measureDiskCleanupGroups } from '../src/workspace/disk-cleanup.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { WorktreeSizeCache } from '../src/workspace/worktree-catalog.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'cairn-cleanup-throttle-'));
  tempDirs.push(root);
  const home = join(root, 'home');
  const workspacesDir = join(root, 'workspaces');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  return { root, paths: statePaths(home, workspacesDir) };
}

describe('disk cleanup probe throttling and WorktreeSizeCache reuse (#8058)', () => {
  it('measureDiskCleanupGroups reuses WorktreeSizeCache within TTL instead of re-walking nested directories', async () => {
    const { paths } = createTempEnv();
    const convId = '11111111-1111-4111-8111-111111111111';
    const scratchDir = join(paths.workspacesDir, convId);
    const nestedDir = join(scratchDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(scratchDir, '.cairn-scratch-session'), '1\n');
    writeFileSync(join(nestedDir, 'a.bin'), Buffer.alloc(1 * 1024 * 1024, 1));

    const cacheDir = paths.teamSkillsCacheDir;
    const nestedCacheDir = join(cacheDir, 'pkg');
    mkdirSync(nestedCacheDir, { recursive: true });
    writeFileSync(join(nestedCacheDir, 'c.bin'), Buffer.alloc(1 * 1024 * 1024, 2));

    const sizeCache = new WorktreeSizeCache(10 * 60 * 1000);
    const baseNow = 1_700_000_000_000;

    const first = await measureDiskCleanupGroups({
      paths,
      reclaimableConversationIds: [convId],
      activeSessionIds: new Set(),
      sizeCache,
      now: baseNow,
    });
    expect(first.find((g) => g.id === 'worktrees')?.sizeMb).toBe(1);
    expect(first.find((g) => g.id === 'caches')?.sizeMb).toBe(1);
    expect(sizeCache.peek(scratchDir)).toBeGreaterThanOrEqual(1024 * 1024);
    expect(sizeCache.peek(cacheDir)).toBeGreaterThanOrEqual(1024 * 1024);

    writeFileSync(join(nestedDir, 'b.bin'), Buffer.alloc(3 * 1024 * 1024, 3));
    writeFileSync(join(nestedCacheDir, 'd.bin'), Buffer.alloc(3 * 1024 * 1024, 4));

    const second = await measureDiskCleanupGroups({
      paths,
      reclaimableConversationIds: [convId],
      activeSessionIds: new Set(),
      sizeCache,
      now: baseNow + 60_000,
    });
    expect(second.find((g) => g.id === 'worktrees')?.sizeMb).toBe(1);
    expect(second.find((g) => g.id === 'caches')?.sizeMb).toBe(1);

    const afterTtl = await measureDiskCleanupGroups({
      paths,
      reclaimableConversationIds: [convId],
      activeSessionIds: new Set(),
      sizeCache,
      now: baseNow + 10 * 60 * 1000 + 1,
    });
    expect(afterTtl.find((g) => g.id === 'worktrees')?.sizeMb).toBe(4);
    expect(afterTtl.find((g) => g.id === 'caches')?.sizeMb).toBe(4);
  });

  it('throttles refreshCleanupInBackground across repeated sendPresence calls within TTL and bypasses on invalidateCleanupCache', async () => {
    const { paths } = createTempEnv();
    const convId = '22222222-2222-4222-8222-222222222222';
    const scratchDir = join(paths.workspacesDir, convId);
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, '.cairn-scratch-session'), '1\n');
    writeFileSync(join(scratchDir, 'data.bin'), Buffer.alloc(1 * 1024 * 1024, 5));

    let currentNow = 1_700_000_000_000;
    const reclaimableWorkspaces = vi.fn(async () => ({ conversationIds: [convId] }));
    const presenceCalls: Array<Record<string, unknown>> = [];
    const client = {
      reclaimableWorkspaces,
      presence: vi.fn(async (body: Record<string, unknown>) => {
        presenceCalls.push(body);
        return { ok: true };
      }),
    } as unknown as MachineClient;

    const ac = new AbortController();
    const workspaces = new WorkspaceManager({ logger: createDaemonLogger({}) });
    const controller = createPresenceController({
      paths,
      logger: createDaemonLogger({}),
      signal: ac.signal,
      release: {
        version: '0.1.0',
        autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
      },
      probeCapabilities: async () => ({ runtimes: [] }),
      machineTools: { list: () => [] } as unknown as MachineToolService,
      desktop: { refresh: async () => ({ ready: false }) } as unknown as DesktopController,
      accountProber: {
        probe: async () => undefined,
        markDirty: () => {},
      } as unknown as CachedAccountProber,
      client,
      machineId: 'm-1',
      diskGuard: {
        check: async () => ({ freeMb: 10_000, status: 'ok' }),
      } as unknown as WorkspaceDiskGuard,
      reclaimOnHeartbeat: async () => 0,
      listCachedProjectIds: () => [],
      workspaces,
      activeSessionIds: new Set(),
      cleanupProbeTtlMs: DEFAULT_CLEANUP_PROBE_TTL_MS,
      now: () => currentNow,
    });

    try {
      controller.handleHello('conn-1');
      await controller.flushPresence();
      await vi.waitFor(() => {
        expect(reclaimableWorkspaces).toHaveBeenCalledTimes(1);
      });

      currentNow += 60_000;
      await controller.sendPresence('conn-1');
      currentNow += 60_000;
      await controller.sendPresence('conn-1');
      currentNow += 60_000;
      await controller.sendPresence('conn-1');
      await new Promise((r) => setTimeout(r, 30));
      expect(reclaimableWorkspaces).toHaveBeenCalledTimes(1);

      writeFileSync(join(scratchDir, 'extra.bin'), Buffer.alloc(2 * 1024 * 1024, 6));
      controller.invalidateCleanupCache();
      await controller.sendPresence('conn-1');
      await vi.waitFor(() => {
        const last = presenceCalls.at(-1) as
          | { capabilities?: { cleanup?: Array<{ id: string; sizeMb: number }> } }
          | undefined;
        expect(last?.capabilities?.cleanup?.find((g) => g.id === 'worktrees')?.sizeMb).toBe(3);
      });
      expect(reclaimableWorkspaces).toHaveBeenCalledTimes(2);

      currentNow += DEFAULT_CLEANUP_PROBE_TTL_MS + 1;
      await controller.sendPresence('conn-1');
      await vi.waitFor(() => {
        expect(reclaimableWorkspaces).toHaveBeenCalledTimes(3);
      });
    } finally {
      controller.stopPresenceTimer();
      ac.abort();
    }
  });
});
