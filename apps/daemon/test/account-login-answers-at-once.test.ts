import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineAccountLoginEventBody } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-login-at-once-'));
  dirs.push(dir);
  return dir;
}

function antigravityRunner() {
  const checks: string[] = [];
  let next = '';
  const mgr = new RunnerAccountsManager({
    home: tempDir(),
    hostHome: tempDir(),
    runtimes: {
      antigravity: {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'agy',
          version: '1.6.0',
        }),
        authStatus: async (_inst: unknown, opts: { env: Record<string, string> }) => {
          checks.push(opts.env.GEMINI_HOME ?? 'host');
          return { kind: 'logged_in', account: { plan: 'Google AI Pro' } };
        },
        login: async (_inst: unknown, _ui: unknown, opts: { env: Record<string, string> }) => {
          const cli = join(opts.env.GEMINI_HOME ?? '', 'antigravity-cli');
          mkdirSync(cli, { recursive: true });
          writeFileSync(
            join(cli, 'antigravity-oauth-token-unified'),
            JSON.stringify({ id_token_email: next }),
          );
          return { kind: 'logged_in', account: { plan: 'Google AI Pro' } };
        },
      } as never,
    },
  });
  const signIn = async (email: string) => {
    next = email;
    checks.length = 0;
    const events: MachineAccountLoginEventBody[] = [];
    await mgr.startLogin({
      loginId: `l-${email}-${Math.random()}`,
      vendor: 'antigravity',
      onEvent: (event) => {
        events.push(event);
      },
    });
    return { done: events.at(-1), checks: [...checks] };
  };
  return { mgr, signIn };
}

describe('an account sign-in answers as soon as the account is known', () => {
  test('it names the account and starts no further check of it or of the others', async () => {
    const { mgr, signIn } = antigravityRunner();
    await signIn('first@example.com');

    const second = await signIn('second@example.com');

    expect(second.done).toMatchObject({ state: 'completed', identity: 'second@example.com' });
    expect(second.checks).toEqual([]);
    expect(mgr.listVendorAccounts('antigravity')).toMatchObject([
      { lastIdentity: 'first@example.com', lastPlan: 'Google AI Pro' },
      { lastIdentity: 'second@example.com', lastPlan: 'Google AI Pro' },
    ]);
  });

  test('the same account again is found by checking only the one it may repeat', async () => {
    const { mgr, signIn } = antigravityRunner();
    const first = await signIn('first@example.com');
    const second = await signIn('second@example.com');

    const again = await signIn('First@example.com');

    expect(again.done).toMatchObject({
      state: 'completed',
      accountId: first.done?.accountId,
      identity: 'First@example.com',
    });
    expect(again.checks.filter((store) => store.includes(second.done?.accountId ?? ''))).toEqual(
      [],
    );
    expect(mgr.listVendorAccounts('antigravity')).toHaveLength(2);
  });

  test('reads antigravity-oauth-token email without probeHostLogin even when login omits account', async () => {
    const checks: string[] = [];
    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      hostHome: tempDir(),
      runtimes: {
        antigravity: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: 'agy',
            version: '1.6.4',
          }),
          authStatus: async (_inst: unknown, opts: { env: Record<string, string> }) => {
            checks.push(opts.env.GEMINI_HOME ?? 'host');
            return { kind: 'logged_in' };
          },
          login: async (_inst: unknown, _ui: unknown, opts: { env: Record<string, string> }) => {
            const cli = join(opts.env.GEMINI_HOME ?? '', 'antigravity-cli');
            mkdirSync(cli, { recursive: true });
            writeFileSync(
              join(cli, 'antigravity-oauth-token'),
              JSON.stringify({ id_token_email: 'omitted@example.com' }),
            );
            return { kind: 'logged_in' };
          },
        } as never,
      },
    });
    const events: MachineAccountLoginEventBody[] = [];
    await mgr.startLogin({
      loginId: 'login-omitted-account',
      vendor: 'antigravity',
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(events.at(-1)).toMatchObject({
      state: 'completed',
      identity: 'omitted@example.com',
    });
    expect(checks).toEqual([]);
  });

  test('probeAccount reuses persisted lastPlan without spawning and fetches missing plan asynchronously', async () => {
    const binDir = tempDir();
    const slowAgy = join(binDir, 'agy-slow');
    const markerFile = join(binDir, 'spawn-count');
    writeFileSync(
      slowAgy,
      `#!/bin/sh
echo x >> "${markerFile}"
sleep 0.25
read -r _
printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"_meta":{"antigravity":{"tier":true}}}}}'
read -r _
printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"_meta":{"antigravity":{"tier":{"name":"Google AI Ultra"}}}}}'
`,
    );
    chmodSync(slowAgy, 0o755);

    const mgr = new RunnerAccountsManager({
      home: tempDir(),
      hostHome: tempDir(),
      runtimes: {
        antigravity: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: slowAgy,
            version: '1.6.4',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            account: { email: 'ultra@example.com' },
          }),
        } as never,
      },
    });
    const inst = { kind: 'available', via: 'executable', command: slowAgy, version: '1.6.4' };
    const cachedMeta = mgr.ensureAccount('antigravity', 'acct_cached', 'cached@example.com', {
      identity: 'cached@example.com',
      plan: 'Google AI Pro',
    });
    const cachedEntry = await mgr.probeAccount('antigravity', cachedMeta, inst, undefined, {
      forceRefresh: false,
    });
    expect(cachedEntry.plan).toBe('Google AI Pro');

    const freshMeta = mgr.ensureAccount('antigravity', 'acct_fresh', 'ultra@example.com', {
      identity: 'ultra@example.com',
    });
    let notified = false;
    const stopWatch = mgr.watch(() => {
      notified = true;
    });
    const startMs = Date.now();
    const entry = await mgr.probeAccount('antigravity', freshMeta, inst, undefined, {
      forceRefresh: false,
    });
    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(150);
    expect(entry.plan).toBeUndefined();

    const deadline = Date.now() + 2_000;
    while (!notified && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    stopWatch();
    expect(notified).toBe(true);
    expect(mgr.listVendorAccounts('antigravity').find((a) => a.id === 'acct_fresh')?.lastPlan).toBe(
      'Google AI Ultra',
    );
  });
});
