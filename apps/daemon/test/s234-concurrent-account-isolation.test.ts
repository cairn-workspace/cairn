import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { accountDirFor, vendorHasAccountDirectoryEnv } from '@cairn/oar-runtime';
import { OAR_HARNESS_ACCOUNT_VENDORS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's234-daemon-iso-'));
  tempDirs.push(dir);
  return dir;
}

describe('s234 concurrent per-task account isolation (daemon)', () => {
  test('persists multiple isolated accounts per vendor and resolves distinct envs concurrently without bleed', async () => {
    const home = makeHome();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });

    for (const vendor of OAR_HARNESS_ACCOUNT_VENDORS.filter(vendorHasAccountDirectoryEnv)) {
      accounts.ensureAccount(vendor, 'acct-a', `${vendor} Account A`);
      accounts.ensureAccount(vendor, 'acct-b', `${vendor} Account B`);
      accounts.setActive(vendor, 'acct-a');

      const reloaded = new RunnerAccountsManager({ home, disableHostProbes: true });
      const snap = (await reloaded.snapshot())[vendor];
      expect(snap?.activeAccountId).toBe('acct-a');
      expect(snap?.accounts.map((a) => a.id)).toEqual(['acct-a', 'acct-b']);

      const resolveEnv = createRuntimeEnvResolver({
        home,
        accounts: reloaded,
        fetchCredential: async () => ({ env: {} }),
      });

      const [envA, envB] = await Promise.all([
        resolveEnv({
          sessionId: `sess-${vendor}-a`,
          runEpoch: 1,
          runtime: vendor,
          accountId: 'acct-a',
        }),
        resolveEnv({
          sessionId: `sess-${vendor}-b`,
          runEpoch: 1,
          runtime: vendor,
          accountId: 'acct-b',
        }),
      ]);

      const dirA = accountDirFor(home, vendor, 'acct-a');
      const dirB = accountDirFor(home, vendor, 'acct-b');
      const hasPath = (env: Readonly<Record<string, string>>, base: string) =>
        Object.values(env).some(
          (v) => v === base || v.startsWith(`${base}${sep}`) || v.startsWith(`${base}/`),
        );
      expect(hasPath(envA, dirA)).toBe(true);
      expect(hasPath(envB, dirB)).toBe(true);
      expect(hasPath(envA, dirB)).toBe(false);
      expect(hasPath(envB, dirA)).toBe(false);
    }
  });

  test('parallel claude child processes with distinct accountIds read isolated CLAUDE_CONFIG_DIR credentials', async () => {
    const home = makeHome();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('claude', 'acct-a', 'Account A');
    accounts.ensureAccount('claude', 'acct-b', 'Account B');
    accounts.setActive('claude', 'acct-a');
    writeFileSync(
      join(accountDirFor(home, 'claude', 'acct-a'), 'cred.json'),
      JSON.stringify({ token: 'secret-token-A' }),
    );
    writeFileSync(
      join(accountDirFor(home, 'claude', 'acct-b'), 'cred.json'),
      JSON.stringify({ token: 'secret-token-B' }),
    );

    const resolveEnv = createRuntimeEnvResolver({
      home,
      accounts,
      fetchCredential: async () => ({ env: {} }),
    });
    const [envA, envB] = await Promise.all([
      resolveEnv({
        sessionId: 'sess-parallel-a',
        runEpoch: 1,
        runtime: 'claude',
        accountId: 'acct-a',
      }),
      resolveEnv({
        sessionId: 'sess-parallel-b',
        runEpoch: 1,
        runtime: 'claude',
        accountId: 'acct-b',
      }),
    ]);

    const runChild = (env: Readonly<Record<string, string>>) =>
      new Promise<{ dir: string; cred: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("fs");const d=process.env.CLAUDE_CONFIG_DIR;console.log(JSON.stringify({dir:d,cred:JSON.parse(fs.readFileSync(d+"/cred.json","utf8")).token}));',
          ],
          { env: { ...process.env, ...env } },
        );
        let out = '';
        child.stdout.on('data', (c) => {
          out += c;
        });
        child.on('exit', (code) =>
          code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`exit ${code}`)),
        );
      });

    const [outA, outB] = await Promise.all([runChild(envA), runChild(envB)]);
    expect(outA.cred).toBe('secret-token-A');
    expect(outB.cred).toBe('secret-token-B');
    expect(outA.dir).not.toBe(outB.dir);
  });

  test('codebuddy resolves isolated CODEBUDDY_CONFIG_DIR per account and strips inherited API key env vars', async () => {
    const home = makeHome();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('codebuddy', 'cb-a', 'CodeBuddy A');
    accounts.ensureAccount('codebuddy', 'cb-b', 'CodeBuddy B');
    accounts.setActive('codebuddy', 'cb-a');

    const resolveEnv = createRuntimeEnvResolver({
      home,
      accounts,
      fetchCredential: async () => ({ env: {} }),
    });
    const envA = await resolveEnv({
      sessionId: 'sess-cb-a',
      runEpoch: 1,
      runtime: 'codebuddy',
      accountId: 'cb-a',
    });
    const envB = await resolveEnv({
      sessionId: 'sess-cb-b',
      runEpoch: 1,
      runtime: 'codebuddy',
      accountId: 'cb-b',
    });
    expect(envA.CODEBUDDY_CONFIG_DIR).toBe(accountDirFor(home, 'codebuddy', 'cb-a'));
    expect(envB.CODEBUDDY_CONFIG_DIR).toBe(accountDirFor(home, 'codebuddy', 'cb-b'));
    expect(envA.CODEBUDDY_API_KEY).toBe('');
    expect(envA.CODEBUDDY_AUTH_TOKEN).toBe('');

    const envExplicit = await resolveEnv({
      sessionId: 'sess-cb-explicit',
      runEpoch: 1,
      runtime: 'codebuddy',
      accountId: 'cb-a',
      dispatchedEnv: { CODEBUDDY_API_KEY: 'granted-key' },
    });
    expect(envExplicit.CODEBUDDY_API_KEY).toBeUndefined();
    expect(envExplicit.CODEBUDDY_AUTH_TOKEN).toBe('');
  });

  test('a new Antigravity account launches agy against its own credential store', () => {
    const home = makeHome();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('antigravity', 'acct-a', 'A');
    accounts.ensureAccount('antigravity', 'acct-b', 'B');

    const launchA = accounts.resolveLaunchEnv('antigravity', 'acct-a');
    const launchB = accounts.resolveLaunchEnv('antigravity', 'acct-b');

    expect(launchA?.env.GEMINI_HOME).toBe(
      join(accountDirFor(home, 'antigravity', 'acct-a'), '.gemini'),
    );
    expect(launchB?.env.GEMINI_HOME).toBe(
      join(accountDirFor(home, 'antigravity', 'acct-b'), '.gemini'),
    );
  });

  test('a quota hold patched for one group never touches the other group or the account-wide hold', () => {
    const home = makeHome();
    const accounts = new RunnerAccountsManager({ home, disableHostProbes: true });
    accounts.ensureAccount('antigravity', 'acct-a', 'A');

    accounts.patchAccount('antigravity', 'acct-a', {
      limitedUntil: 5000,
      cooldownUntil: 6000,
      quotaGroup: '3p',
    });
    const held = accounts.listVendorAccounts('antigravity')[0];
    expect(held?.groupHolds).toEqual({
      '3p': { limitedUntil: 5000, cooldownUntil: 6000, heldAt: expect.any(Number) },
    });
    expect(held?.groupHolds?.['3p']?.heldAt).toBeGreaterThan(Date.now() - 60_000);
    expect(held?.limitedUntil).toBeUndefined();

    accounts.patchAccount('antigravity', 'acct-a', {
      limitedUntil: null,
      cooldownUntil: null,
      quotaGroup: '3p',
    });
    expect(accounts.listVendorAccounts('antigravity')[0]?.groupHolds).toBeUndefined();
  });
});
