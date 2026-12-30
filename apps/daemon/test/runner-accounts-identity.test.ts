import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const ACCOUNT_ID = 'dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d';
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const unavailable: RunnerAccountRuntime = { installation: async () => ({ kind: 'not_found' }) };

function codexRuntime(usage: () => AccountUsageSnapshot | null): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/codex',
      version: '1.0.0',
    }),
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'mock',
      account: { accountId: ACCOUNT_ID, plan: 'plus' },
    }),
    accountUsage: async () => {
      const snapshot = usage();
      if (snapshot === null) throw new Error('usage endpoint unreachable');
      return snapshot;
    },
  } as RunnerAccountRuntime;
}

const withEmail = (): AccountUsageSnapshot => ({
  kind: 'available',
  plan: 'plus',
  email: 'owner@example.com',
  rateLimited: false,
  windows: [],
});

function manager(usage: () => AccountUsageSnapshot | null): RunnerAccountsManager {
  const home = mkdtempSync(join(tmpdir(), 'cairn-identity-'));
  tempDirs.push(home);
  return new RunnerAccountsManager({
    home,
    now: () => 1_700_000_000_000,
    runtimes: {
      claude: unavailable,
      codex: codexRuntime(usage),
      devin: unavailable,
      opencode: unavailable,
      antigravity: unavailable,
    },
  });
}

describe('a login whose CLI reports only an account id is named by the email its usage reports', () => {
  test('the host login it imports is labelled and identified by the email, not ID <uuid>', async () => {
    const mgr = manager(withEmail);
    expect((await mgr.snapshot()).codex?.detected).toBeUndefined();
    await mgr.importHostLogin('codex');
    const accounts = (await mgr.snapshot()).codex?.accounts ?? [];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      label: 'owner@example.com',
      identity: 'owner@example.com',
    });
  });

  test('an added account keeps the email it was seen with when a later usage read fails', async () => {
    let usage: AccountUsageSnapshot | null = withEmail();
    const mgr = manager(() => usage);
    mgr.ensureAccount('codex', 'acct_1', 'Codex');
    expect((await mgr.snapshot()).codex?.accounts.map((a) => a.identity)).toEqual([
      'owner@example.com',
    ]);
    usage = null;
    expect((await mgr.snapshot()).codex?.accounts.map((a) => a.identity)).toEqual([
      'owner@example.com',
    ]);
  });

  test('with no email anywhere, the account id is the identity', async () => {
    const mgr = manager(() => ({ kind: 'available', rateLimited: false, windows: [] }));
    mgr.ensureAccount('codex', 'acct_1', 'Codex');
    expect((await mgr.snapshot()).codex?.accounts.map((a) => a.identity)).toEqual([
      `ID ${ACCOUNT_ID}`,
    ]);
  });
});
