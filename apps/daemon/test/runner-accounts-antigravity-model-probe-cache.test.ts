import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createProviderCatalogCache } from '../src/runtime/oar/provider-catalog-cache.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBinary(dir: string, name: string, body: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, body, { mode: 0o755 });
  return filePath;
}

function inactiveRuntime(): RunnerAccountRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
  };
}

function stubRuntimes(
  antigravity: RunnerAccountRuntime,
): Record<RunnerAccountVendor, RunnerAccountRuntime> {
  return Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((vendor) => [
      vendor,
      vendor === 'antigravity' ? antigravity : inactiveRuntime(),
    ]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runner-accounts Antigravity listModels cache', () => {
  test('skips runtime.listModels on periodic probe when ProviderCatalogCache has matching binary fingerprint', async () => {
    const dir = makeTempDir('cairn-agy-probe-cache-');
    const fakeBin = makeFakeBinary(dir, 'agy', '#!/bin/sh\nexit 0\n');
    const catalogCache = createProviderCatalogCache({
      filePath: join(dir, 'provider-catalog-cache.json'),
    });
    catalogCache.set('antigravity', fakeBin, {
      runtime: 'antigravity',
      installState: 'available',
      installable: false,
      version: '0.10.0',
      authState: 'logged_in',
      models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      probedAt: Date.now(),
    });

    const listModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }],
    }));

    const mgr = new RunnerAccountsManager({
      home: join(dir, 'runner-home'),
      hostHome: join(dir, 'host-home'),
      catalogCache,
      runtimes: stubRuntimes({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: fakeBin,
          version: '0.10.0',
        }),
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'agy',
          account: { email: 'user@example.com', plan: 'Google AI Pro' },
        }),
        listModels,
      }),
    });
    mgr.ensureAccount('antigravity', 'acct_1', 'Antigravity');

    const snap1 = await mgr.snapshot({ forceRefresh: false });
    const snap2 = await mgr.snapshot({ forceRefresh: false });

    expect(snap1.antigravity?.accounts[0]?.state).toBe('signed-in');
    expect(snap2.antigravity?.accounts[0]?.state).toBe('signed-in');
    expect(listModels).toHaveBeenCalledTimes(0);

    await mgr.snapshot({ forceRefresh: true });
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  test('caches verified Antigravity listModels across periodic probes and re-probes on binary fingerprint change', async () => {
    const dir = makeTempDir('cairn-agy-probe-mem-');
    const fakeBin = makeFakeBinary(dir, 'agy', '#!/bin/sh\nexit 0\n');

    const listModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }],
    }));

    const mgr = new RunnerAccountsManager({
      home: join(dir, 'runner-home'),
      hostHome: join(dir, 'host-home'),
      runtimes: stubRuntimes({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: fakeBin,
          version: '0.10.0',
        }),
        authStatus: async () => ({
          kind: 'logged_in',
          source: 'agy',
          account: { email: 'user@example.com', plan: 'Google AI Pro' },
        }),
        listModels,
      }),
    });
    mgr.ensureAccount('antigravity', 'acct_1', 'Antigravity');

    await mgr.snapshot({ forceRefresh: false });
    expect(listModels).toHaveBeenCalledTimes(1);

    await mgr.snapshot({ forceRefresh: false });
    await mgr.snapshot({ forceRefresh: false });
    expect(listModels).toHaveBeenCalledTimes(1);

    writeFileSync(fakeBin, '#!/bin/sh\n# upgraded binary payload\nexit 0\n', { mode: 0o755 });
    await mgr.snapshot({ forceRefresh: false });
    expect(listModels).toHaveBeenCalledTimes(2);
  });
});
