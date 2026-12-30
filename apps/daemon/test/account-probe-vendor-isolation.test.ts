import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineCapabilities } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createAccountProber,
  createCachedAccountProber,
} from '../src/engine/machine-oar-runner/capabilities.js';
import { createPresenceController } from '../src/engine/machine-oar-runner/presence.js';
import type { OarPresenceCapabilities } from '../src/engine/oar/presence-capabilities.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
} from '../src/engine/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';
import { statePaths } from '../src/machine/state.js';
import { createMachineToolService } from '../src/machine/tools/service.js';
import { fakeLogger } from './fake-logger.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function unavailableRuntime(): RunnerAccountRuntime {
  return { installation: async () => ({ kind: 'not_found' }) };
}

describe('per-vendor dirty isolation in account prober and presence controller', () => {
  test('markDirty({ vendors }) scopes snapshot to dirty vendors and preserves untouched cached vendors', async () => {
    const calls: Array<{ forceRefresh?: boolean; vendors?: readonly string[] } | undefined> = [];
    const snapshot = vi.fn(
      async (opts?: {
        readonly forceRefresh?: boolean;
        readonly vendors?: readonly string[];
      }): Promise<MachineCapabilities['accounts']> => {
        calls.push(opts);
        if (opts?.vendors?.includes('codebuddy')) {
          return {
            codebuddy: {
              activeAccountId: 'cb-2',
              accounts: [{ id: 'cb-2', label: 'cb-2', state: 'signed-in', paused: false }],
            },
          };
        }
        return {
          antigravity: {
            activeAccountId: 'agy-1',
            accounts: [{ id: 'agy-1', label: 'agy-1', state: 'signed-in', paused: false }],
          },
          codebuddy: {
            activeAccountId: 'cb-1',
            accounts: [{ id: 'cb-1', label: 'cb-1', state: 'unknown', paused: false }],
          },
        };
      },
    );

    const prober = createCachedAccountProber({
      snapshot,
      withGrace: async (p) => await p,
    });

    const first = await prober.probe();
    expect(first?.antigravity?.activeAccountId).toBe('agy-1');
    expect(first?.codebuddy?.activeAccountId).toBe('cb-1');

    prober.markDirty({ vendors: ['codebuddy'], force: false });
    const second = await prober.probe();

    expect(calls).toEqual([
      { forceRefresh: true },
      { forceRefresh: false, vendors: ['codebuddy'] },
    ]);
    expect(second?.antigravity?.activeAccountId).toBe('agy-1');
    expect(second?.codebuddy?.activeAccountId).toBe('cb-2');
  });

  test('presence runtime auth flutter to unknown or non-account runtimes does not dirty accounts; real auth change dirties only that vendor', async () => {
    const root = makeTempDir('cairn-presence-dirty-');
    const paths = statePaths(join(root, 'home'), join(root, 'workspaces'));
    const ac = new AbortController();

    const rt = (
      runtime: 'antigravity' | 'codebuddy' | 'pi',
      authState: 'logged_in' | 'logged_out' | 'unknown',
    ) => ({
      runtime,
      installState: 'available' as const,
      installable: false,
      authState,
      probedAt: 1,
    });
    let currentRuntimes: OarPresenceCapabilities['runtimes'] = [
      rt('antigravity', 'logged_in'),
      rt('codebuddy', 'logged_in'),
      rt('pi', 'logged_in'),
    ];

    const markDirty = vi.fn();
    const presence = createPresenceController({
      paths,
      logger: fakeLogger(),
      signal: ac.signal,
      release: {
        version: null,
        autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
      },
      probeCapabilities: async () => ({ runtimes: currentRuntimes }),
      machineTools: createMachineToolService({
        serverUrl: 'http://127.0.0.1:1',
        profilesRoot: join(root, 'profiles'),
      }),
      desktop: {
        refresh: async () => ({ ready: false, reason: 'disabled' }),
      } as never,
      accountProber: {
        probe: async () => ({}),
        markDirty,
      },
      client: {
        presence: async () => ({}),
      } as never,
      machineId: 'm-1',
      diskGuard: {
        check: async () => ({ freeMb: 10_000, floorMb: 1_000, blocked: false, reclaimed: 0 }),
      } as never,
      reclaimOnHeartbeat: async () => 0,
      listCachedProjectIds: () => [],
    });

    presence.handleHello('conn-1');
    await presence.flushPresence();
    expect(markDirty).toHaveBeenCalledTimes(0);

    // Transient timeout on codebuddy (-> unknown) + non-account pi flip -> must NOT dirty!
    currentRuntimes = [
      rt('antigravity', 'logged_in'),
      rt('codebuddy', 'unknown'),
      rt('pi', 'logged_out'),
    ];
    await presence.sendPresence('conn-1');

    // Recovery back to logged_in -> still must NOT dirty!
    currentRuntimes = [
      rt('antigravity', 'logged_in'),
      rt('codebuddy', 'logged_in'),
      rt('pi', 'logged_in'),
    ];
    await presence.sendPresence('conn-1');
    expect(markDirty).toHaveBeenCalledTimes(0);

    // Genuine sign-out on codebuddy -> must dirty ONLY ['codebuddy']!
    currentRuntimes = [
      rt('antigravity', 'logged_in'),
      rt('codebuddy', 'logged_out'),
      rt('pi', 'logged_in'),
    ];
    await presence.sendPresence('conn-1');
    expect(markDirty).toHaveBeenCalledTimes(1);
    expect(markDirty).toHaveBeenCalledWith({ vendors: ['codebuddy'] });

    ac.abort();
    presence.stopPresenceTimer();
  });

  test('RunnerAccountsManager vendor-scoped snapshot skips Antigravity probes and progressive emission never triggers recursive forceRefresh', async () => {
    const root = makeTempDir('cairn-vendor-iso-');
    const fakeAgy = join(root, 'agy');
    writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const agyListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
    }));
    const agyAuth = vi.fn(async () => ({
      kind: 'logged_in' as const,
      source: 'agy',
      account: { email: 'agy@example.com', plan: 'Google AI Pro' },
    }));
    const cbAuth = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 140));
      return {
        kind: 'logged_in' as const,
        source: 'codebuddy',
        account: { email: 'cb@example.com' },
      };
    });

    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, unavailableRuntime()]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
    runtimes.antigravity = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: fakeAgy,
        version: '1.6.5',
      }),
      authStatus: agyAuth,
      listModels: agyListModels,
    };
    runtimes.codebuddy = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codebuddy',
        version: '2.0.0',
      }),
      authStatus: cbAuth,
    };

    const manager = new RunnerAccountsManager({
      home: join(root, 'home'),
      hostHome: join(root, 'host-home'),
      probeTimeoutMs: 5_000,
      usageProbeTimeoutMs: 5_000,
      runtimes,
    });
    manager.ensureAccount('antigravity', 'acct_agy_1', 'AGY 1');

    const prober = createAccountProber(manager, () => {});
    let progressiveEvents = 0;
    const unwatch = manager.watch((change) => {
      if (change?.kind === 'progressive') {
        progressiveEvents += 1;
        prober.syncObserved?.();
        return;
      }
      prober.markDirty(
        change?.vendor !== undefined
          ? { vendors: [change.vendor], force: change.kind !== 'retry' }
          : undefined,
      );
    });

    let lateResolves = 0;
    const first = await prober.probe(() => {
      lateResolves += 1;
    });
    expect(first?.antigravity?.accounts[0]?.state).toBe('signed-in');
    expect(agyListModels).toHaveBeenCalledTimes(1);
    expect(progressiveEvents).toBeGreaterThanOrEqual(1);
    // Progressive emission during the snapshot must NOT have marked the prober dirty for a second forced pass.
    expect(lateResolves).toBe(0);

    // Follow-up probe sees no dirty work -> 0 additional Antigravity calls.
    await prober.probe();
    expect(agyListModels).toHaveBeenCalledTimes(1);
    expect(agyAuth).toHaveBeenCalledTimes(1);

    // Scoped vendor snapshot for codebuddy must NOT touch Antigravity at all while keeping Antigravity in snapshot.
    const scoped = await manager.snapshot({ vendors: ['codebuddy'], forceRefresh: false });
    expect(scoped.antigravity?.accounts[0]?.id).toBe('acct_agy_1');
    expect(scoped.codebuddy?.detected?.identity).toBe('cb@example.com');
    expect(agyListModels).toHaveBeenCalledTimes(1);
    expect(agyAuth).toHaveBeenCalledTimes(1);

    unwatch();
  });

  test('invokes accountUsage only when runtime is available and provides accountUsage', async () => {
    const root = makeTempDir('cairn-usage-probe-guard-');
    const claudeAuth = vi.fn(async () => ({
      kind: 'logged_in' as const,
      source: 'claude',
      account: { email: 'claude@example.com' },
    }));
    const claudeUsage = vi.fn(async () => ({
      kind: 'available' as const,
      rateLimited: false,
      windows: [],
    }));
    const codexUsage = vi.fn(async () => ({
      kind: 'available' as const,
      rateLimited: false,
      windows: [],
    }));

    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, unavailableRuntime()]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
    runtimes.claude = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/claude',
        version: '1.0.0',
      }),
      authStatus: claudeAuth,
      accountUsage: claudeUsage,
    };
    runtimes.codex = {
      installation: async () => ({ kind: 'not_found' }),
      accountUsage: codexUsage,
    };

    const manager = new RunnerAccountsManager({
      home: join(root, 'home'),
      hostHome: join(root, 'host-home'),
      probeTimeoutMs: 5_000,
      usageProbeTimeoutMs: 5_000,
      runtimes,
    });
    manager.ensureAccount('claude', 'acct_claude_1', 'Claude 1');
    manager.ensureAccount('codex', 'acct_codex_1', 'Codex 1');

    const snap = await manager.snapshot({ vendors: ['claude', 'codex'], forceRefresh: true });
    expect(snap.claude?.accounts[0]?.state).toBe('signed-in');
    expect(claudeUsage).toHaveBeenCalledTimes(1);
    expect(codexUsage).not.toHaveBeenCalled();
  });
});
