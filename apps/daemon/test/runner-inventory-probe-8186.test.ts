import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CAIRN_DESKTOP_APP_ID, resolveCairnHome } from '@cairn/shared/node';
import { describe, expect, it, vi } from 'vitest';
import { QuotaRefreshCoordinator } from '../src/engine/oar/runner-accounts/quota-refresh-coordinator.js';
import { createRunnerInventoryProbe } from '../src/engine/oar/runner-inventory-probe.js';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import { resolveDaemonDiskPaths, resolveDesktopAppDataDir } from '../src/machine/paths.js';

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

describe('issue #8186 daemon architecture consolidation', () => {
  it('has zero direct @botiverse/oar imports inside apps/daemon/src', () => {
    const srcDir = resolve(import.meta.dirname, '../src');
    const offenders: string[] = [];
    for (const file of walkTsFiles(srcDir)) {
      const content = readFileSync(file, 'utf8');
      if (/from\s+['"]@botiverse\/oar(?:\/[^'"]*)?['"]/.test(content)) {
        offenders.push(file.slice(srcDir.length + 1));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('unifies canonical daemon home and desktop app-data disk paths', () => {
    expect(CAIRN_DESKTOP_APP_ID).toBe('com.xiechimon.cairn');
    expect(
      resolveCairnHome({ env: { CAIRN_HOME: '/tmp/custom-cairn' }, userHome: '/Users/alice' }),
    ).toBe(resolve('/tmp/custom-cairn'));
    expect(resolveCairnHome({ env: {}, userHome: '/Users/alice' })).toBe(
      resolve('/Users/alice/.cairn'),
    );

    const darwinDir = resolveDesktopAppDataDir({}, 'darwin', '/Users/alice');
    expect(darwinDir).toBe(
      join('/Users/alice', 'Library', 'Application Support', 'com.xiechimon.cairn'),
    );
    expect(
      resolveDesktopHostPaths({ env: {}, platform: 'darwin', home: '/Users/alice' }).appDataDir,
    ).toBe(darwinDir);

    const disk = resolveDaemonDiskPaths({
      env: {},
      platform: 'linux',
      home: '/home/alice',
    });
    expect(disk.cairnHome).toBe(resolve('/home/alice/.cairn'));
    expect(disk.desktopAppDataDir).toBe(join('/home/alice', '.config', 'com.xiechimon.cairn'));
  });

  it('collects unified RunnerInventoryProbe output and degrades cleanly on offline/cold-start errors', async () => {
    const probe = createRunnerInventoryProbe({
      collectCapabilities: vi.fn(async () => ({
        codexLogin: { state: 'absent' as const },
        runtimes: [],
        probeSpawnsLastHour: 0,
      })),
      collectAccounts: vi.fn(async () => ({})),
    });

    const snapshot = await probe.collect();
    expect(snapshot.capabilities.codexLogin?.state).toBe('absent');
    expect(snapshot.capabilities.runtimes).toEqual([]);
    expect(snapshot.accounts).toEqual({});
    expect(snapshot.probeSpawnsLastHour).toBe(0);

    const onError = vi.fn();
    const failingProbe = createRunnerInventoryProbe({
      collectCapabilities: vi.fn(async () => {
        throw new Error('cli missing on cold start');
      }),
      collectAccounts: vi.fn(async () => {
        throw new Error('offline');
      }),
      onError,
    });

    const degraded = await failingProbe.collect();
    expect(degraded.capabilities).toEqual({ probeSpawnsLastHour: 0 });
    expect(degraded.accounts).toBeUndefined();
    expect(degraded.probeSpawnsLastHour).toBe(0);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent manual refreshes in QuotaRefreshCoordinator', async () => {
    let resolveProbe: ((entry: { id: string; state: 'signed-in' }) => void) | undefined;
    const probeAccount = vi.fn(
      () =>
        new Promise<{ id: string; state: 'signed-in' }>((resolvePromise) => {
          resolveProbe = resolvePromise;
        }),
    );
    const patchAccount = vi.fn();
    const notifyObserved = vi.fn();

    const coordinator = new QuotaRefreshCoordinator({
      owner: {},
      getAccount: (_vendor, id) => ({ id, createdAt: 0 }) as never,
      probeAccount: probeAccount as never,
      patchAccount: patchAccount as never,
      notifyObserved,
    });

    const first = coordinator.refreshAccountQuota('claude', 'acct-1');
    const second = coordinator.refreshAccountQuota('claude', 'acct-1');
    expect(probeAccount).toHaveBeenCalledTimes(1);

    resolveProbe?.({ id: 'acct-1', state: 'signed-in' });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.ok).toBe(true);
    expect(r2).toEqual(r1);
    expect(patchAccount).toHaveBeenCalledTimes(1);
    expect(notifyObserved).toHaveBeenCalledTimes(1);
  });
});
