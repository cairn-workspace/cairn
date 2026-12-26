import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, UtcInstant } from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoInstant(value: string): UtcInstant {
  const parsed = utcInstantFromDate(new Date(value));
  if (parsed === null) throw new Error(`invalid instant: ${value}`);
  return parsed;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function unavailableRuntime(): RunnerAccountRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
  };
}

function installedSnapshot(): AvailableInstallation {
  return {
    kind: 'available',
    via: 'executable',
    command: '/usr/local/bin/claude',
    version: '1.0.0',
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('RunnerAccountsManager cold-start seeding and usage retention', () => {
  test('seeds persisted accounts from state.json into cachedSnapshot before slow CLI probes settle', async () => {
    const home = makeTempDir('cairn-cold-seed-');
    const accountsDir = join(home, 'accounts');
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          claude: {
            activeAccountId: 'acct-1',
            order: ['acct-1'],
            accounts: {
              'acct-1': {
                id: 'acct-1',
                label: 'Work Claude',
                paused: false,
                lastIdentity: 'work@example.com',
                lastPlan: 'pro',
              },
            },
          },
        },
      }),
    );

    const slowInstall = deferred<AvailableInstallation>();
    const mgr = new RunnerAccountsManager({
      home,
      runtimes: {
        claude: {
          installation: () => slowInstall.promise,
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'mock',
            account: { email: 'work@example.com', plan: 'pro' },
          }),
        },
        codex: unavailableRuntime(),
        antigravity: unavailableRuntime(),
        opencode: unavailableRuntime(),
        cursor: unavailableRuntime(),
        qwen: unavailableRuntime(),
        kimi: unavailableRuntime(),
        codebuddy: unavailableRuntime(),
        doubao: unavailableRuntime(),
      },
      probeTimeoutMs: 5_000,
    });

    const pending = mgr.snapshot();
    await Promise.resolve();

    const cached = mgr.cachedSnapshot();
    expect(cached.claude?.activeAccountId).toBe('acct-1');
    expect(cached.claude?.accounts).toHaveLength(1);
    expect(cached.claude?.accounts[0]?.id).toBe('acct-1');
    expect(cached.claude?.accounts[0]?.identity).toBe('work@example.com');
    expect(cached.claude?.accounts[0]?.plan).toBe('pro');
    expect(cached.claude?.accounts[0]?.state).toBe('signed-in');

    slowInstall.resolve(installedSnapshot());
    const finalSnap = await pending;
    expect(finalSnap.claude?.accounts[0]?.state).toBe('signed-in');
  });

  test('retains lastProbedUsage when accountUsage misses on a signed-in account and clears on signed-out', async () => {
    const home = makeTempDir('cairn-usage-keep-');
    const accountsDir = join(home, 'accounts');
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({
        version: 1,
        vendors: {
          claude: {
            activeAccountId: 'acct-1',
            order: ['acct-1'],
            accounts: {
              'acct-1': {
                id: 'acct-1',
                label: 'Work Claude',
                paused: false,
                lastIdentity: 'work@example.com',
              },
            },
          },
        },
      }),
    );

    let clock = 1_800_000_000_000;
    const authKind: 'logged_in' | 'logged_out' = 'logged_in';
    let usageMode: 'ok' | 'empty' | 'throw' = 'ok';
    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: {
          installation: async () => installedSnapshot(),
          authStatus: async () =>
            authKind === 'logged_in'
              ? {
                  kind: 'logged_in',
                  source: 'mock',
                  account: { email: 'work@example.com', plan: 'pro' },
                }
              : { kind: 'logged_out', source: 'mock' },
          accountUsage: async () => {
            if (usageMode === 'throw') throw new Error('usage timeout');
            if (usageMode === 'empty')
              return { kind: 'available', rateLimited: false, windows: [] };
            return {
              kind: 'available',
              plan: 'pro',
              email: 'work@example.com',
              rateLimited: false,
              windows: [
                {
                  id: 'five_hour',
                  label: '5h',
                  durationMs: 18_000_000,
                  scope: { kind: 'account' },
                  usedRatio: 0.42,
                  resetsAt: isoInstant('2026-12-26T06:00:00Z'),
                },
              ],
            };
          },
        },
        codex: unavailableRuntime(),
        antigravity: unavailableRuntime(),
        opencode: unavailableRuntime(),
        cursor: unavailableRuntime(),
        qwen: unavailableRuntime(),
        kimi: unavailableRuntime(),
        codebuddy: unavailableRuntime(),
        doubao: unavailableRuntime(),
      },
      probeTimeoutMs: 5_000,
    });

    const snap1 = await mgr.snapshot();
    expect(snap1.claude?.accounts[0]?.state).toBe('signed-in');
    expect(snap1.claude?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(snap1.claude?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(42);

    clock += 600_000;
    usageMode = 'empty';
    const snap2 = await mgr.snapshot();
    expect(snap2.claude?.accounts[0]?.state).toBe('signed-in');
    expect(snap2.claude?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(snap2.claude?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(42);

    clock += 600_000;
    usageMode = 'throw';
    const snap3 = await mgr.snapshot();
    expect(snap3.claude?.accounts[0]?.state).toBe('signed-in');
    expect(snap3.claude?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(42);

    const meta = mgr.listVendorAccounts('claude')[0]!;
    const signedOut = await mgr.probeAccount('claude', meta, installedSnapshot(), {
      kind: 'logged_out',
      source: 'mock',
    });
    expect(signedOut.state).toBe('signed-out');
    expect(signedOut.usage).toBeUndefined();
  });
});
