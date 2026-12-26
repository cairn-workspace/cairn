import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

function antigravityRunner(options?: { omitLoginAccount?: boolean }) {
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
          return options?.omitLoginAccount
            ? { kind: 'logged_in' }
            : { kind: 'logged_in', account: { plan: 'Google AI Pro' } };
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

  test('skips host probe when OAR login returns logged_in without account but local store has email', async () => {
    const { mgr, signIn } = antigravityRunner({ omitLoginAccount: true });

    const first = await signIn('local-only@example.com');

    expect(first.done).toMatchObject({ state: 'completed', identity: 'local-only@example.com' });
    expect(first.checks).toEqual([]);
    expect(mgr.listVendorAccounts('antigravity')).toMatchObject([
      { lastIdentity: 'local-only@example.com' },
    ]);
  });
});
