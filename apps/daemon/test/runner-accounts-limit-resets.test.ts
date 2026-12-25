import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AccountUsageSnapshot,
  type LimitResetOptions,
  type LimitResetResult,
  type UtcInstant,
  utcInstantFromDate,
} from '@botiverse/oar';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
  if (parsed === null) throw new Error(`invalid test instant: ${value}`);
  return parsed;
}

function createUnavailableRuntime(): RunnerAccountRuntime {
  return { installation: async () => ({ kind: 'not_found' }) };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('RunnerAccountsManager limitResets', () => {
  test('probe surfaces limitResets on capabilities.accounts[vendor].accounts[]', async () => {
    const home = makeTempDir('cairn-lr-probe-');
    const expiresIso = '2026-12-30T12:00:00.000Z';
    const usageSnapshot: AccountUsageSnapshot = {
      kind: 'available',
      email: 'dev@example.com',
      plan: 'pro',
      rateLimited: false,
      windows: [],
      limitResets: {
        available: 1,
        resets: [
          {
            id: 'r-earliest',
            status: 'available',
            title: '5-hour reset',
            expiresAt: isoInstant(expiresIso),
          },
        ],
      },
    };
    const codexRuntime: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codex',
        version: '0.100.0',
      }),
      authStatus: async () => ({ kind: 'logged_in', source: 'mock' }),
      accountUsage: async () => usageSnapshot,
    };

    const unavailable = createUnavailableRuntime();
    const manager = new RunnerAccountsManager({
      home,
      runtimes: {
        codex: codexRuntime,
        claude: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    manager.ensureAccount('codex', 'acct_1', 'Work');
    const snap = await manager.snapshot();
    const account = snap.codex?.accounts[0];
    expect(account?.limitResets).toEqual({
      available: 1,
      resets: [
        {
          id: 'r-earliest',
          status: 'available',
          title: '5-hour reset',
          expiresAt: Date.parse(expiresIso),
        },
      ],
    });
  });

  test('redeemLimitReset deduplicates by idempotencyKey and maps no_reset and consent_required', async () => {
    const home = makeTempDir('cairn-lr-redeem-');
    let nextResult: LimitResetResult = { kind: 'reset' };
    const redeemSpy = vi.fn(
      async (_inst: unknown, _opts: LimitResetOptions): Promise<LimitResetResult> => nextResult,
    );
    const codexRuntime: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/codex',
        version: '0.100.0',
      }),
      authStatus: async () => ({ kind: 'logged_in', source: 'mock' }),
      redeemLimitReset: redeemSpy as RunnerAccountRuntime['redeemLimitReset'],
    };

    const unavailable = createUnavailableRuntime();
    const manager = new RunnerAccountsManager({
      home,
      runtimes: {
        codex: codexRuntime,
        claude: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    manager.ensureAccount('codex', 'acct_1', 'Work');

    await manager.redeemLimitReset('codex', 'acct_1', {
      idempotencyKey: 'key-1',
      resetId: 'r-earliest',
    });
    await manager.redeemLimitReset('codex', 'acct_1', {
      idempotencyKey: 'key-1',
      resetId: 'r-earliest',
    });
    expect(redeemSpy).toHaveBeenCalledTimes(1);
    expect(redeemSpy.mock.calls[0]?.[1]).toMatchObject({
      idempotencyKey: 'key-1',
      resetId: 'r-earliest',
    });
    expect(redeemSpy.mock.calls[0]?.[1]?.fiveHourLimitConsent).toBeUndefined();

    nextResult = { kind: 'no_reset' };
    await expect(
      manager.redeemLimitReset('codex', 'acct_1', { idempotencyKey: 'key-2' }),
    ).rejects.toThrow(/no limit reset/i);

    nextResult = { kind: 'unsupported', reason: 'consent_required' };
    await expect(
      manager.redeemLimitReset('codex', 'acct_1', { idempotencyKey: 'key-3' }),
    ).rejects.toThrow(/fiveHourLimitConsent/i);
  });
});
