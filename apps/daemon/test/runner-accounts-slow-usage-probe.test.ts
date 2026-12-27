import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageReadOptions, AccountUsageSnapshot } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('RunnerAccountsManager usage probe on a slow machine', () => {
  test('a usage query slower than the auth probe budget still reports its windows', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-slow-usage-'));
    tempDirs.push(home);
    const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
    const received: Array<AccountUsageReadOptions | undefined> = [];
    const slowAntigravity: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/agy',
        version: '1.5.32',
      }),
      authStatus: async () => ({ kind: 'logged_in', source: 'mock' }),
      accountUsage: async (_installation, options): Promise<AccountUsageSnapshot> => {
        received.push(options);
        await new Promise((resolve) => setTimeout(resolve, 150));
        return {
          kind: 'available',
          rateLimited: false,
          windows: [
            {
              id: 'gemini-weekly',
              label: 'Gemini Models · Weekly Limit',
              durationMs: 604_800_000,
              scope: { kind: 'models', name: 'Gemini Models' },
              usedRatio: 0.488,
            },
          ],
        };
      },
    };
    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 40,
      usageProbeTimeoutMs: 2_000,

      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: slowAntigravity,
      },
    });
    manager.ensureAccount('antigravity', 'acct_slow', 'Antigravity');

    const snapshot = await manager.snapshot({ manualRefresh: true });

    expect(snapshot.antigravity?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(received.some((options) => options?.timeoutMs === 2_000)).toBe(true);
  });
});

describe('RunnerAccountsManager sign-in state on a slow machine', () => {
  test('an account whose login check outlasts the short probe cap but whose quota reads is signed-in, not unknown', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-slow-auth-'));
    tempDirs.push(home);
    const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };
    const slowAntigravity: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/agy',
        version: '1.5.32',
      }),
      authStatus: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { kind: 'logged_in', source: 'mock' };
      },
      accountUsage: async (): Promise<AccountUsageSnapshot> => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return {
          kind: 'available',
          rateLimited: false,
          windows: [
            {
              id: 'gemini-weekly',
              label: 'Gemini Models · Weekly Limit',
              durationMs: 604_800_000,
              scope: { kind: 'models', name: 'Gemini Models' },
              usedRatio: 0.55,
            },
          ],
        };
      },
    };
    const manager = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 40,
      usageProbeTimeoutMs: 2_000,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: slowAntigravity,
      },
    });
    manager.ensureAccount('antigravity', 'acct_slow', 'Antigravity');

    const snapshot = await manager.snapshot({ manualRefresh: true });

    expect(snapshot.antigravity?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(snapshot.antigravity?.accounts[0]?.state).toBe('signed-in');
  });
});
