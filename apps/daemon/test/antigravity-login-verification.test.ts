import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function createAntigravityRunner(opts: {
  cliLogContent?: string;
  authStatusResult: Record<string, unknown>;
}) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-agy-login-verify-'));
  dirs.push(home);
  const mgr = new RunnerAccountsManager({
    home,
    runtimes: {
      antigravity: {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'agy',
          version: '1.6.0',
        }),
        authStatus: async (_inst: unknown, callOpts: { env: Record<string, string> }) => {
          if (opts.cliLogContent !== undefined && callOpts.env.GEMINI_HOME) {
            const logDir = join(callOpts.env.GEMINI_HOME, 'antigravity-cli');
            mkdirSync(logDir, { recursive: true });
            writeFileSync(join(logDir, 'cli.log'), opts.cliLogContent, 'utf8');
          }
          return opts.authStatusResult;
        },
        login: async () => ({ kind: 'logged_in' }),
      } as never,
    },
  });

  const signIn = async () => {
    const events: Array<{ state: string; accountId?: string; error?: string }> = [];
    await mgr.startLogin({
      loginId: `login_${Math.random()}`,
      vendor: 'antigravity',
      onEvent: (ev) => {
        events.push(ev as never);
      },
    });
    return events;
  };

  const accountFolders = () => {
    const root = join(home, 'accounts', 'antigravity');
    return existsSync(root) ? readdirSync(root).filter((n) => n.startsWith('acct_')) : [];
  };

  return { mgr, signIn, accountFolders };
}

describe('fresh antigravity login verification guard (#7138)', () => {
  test('surfaces Google 403 verification URL as failed login and cleans up fresh acct dir', async () => {
    const { mgr, signIn, accountFolders } = createAntigravityRunner({
      cliLogContent: [
        '2026-12-25T21:00:00Z ERROR loadCodeAssist failed: PERMISSION_DENIED (code 403): Verify your account to continue.',
        '2026-12-25T21:00:00Z ERROR validation_url="https://support.google.com/accounts?p=al_alert"',
      ].join('\n'),
      authStatusResult: {
        kind: 'unknown',
        detail: 'agy models ended without saying whether it is signed in',
      },
    });

    const events = await signIn();
    const terminal = events.at(-1);

    expect(terminal?.state).toBe('failed');
    expect(terminal?.error ?? '').toContain('Verify your account');
    expect(terminal?.error ?? '').toContain('https://support.google.com/accounts?p=al_alert');
    expect(mgr.listVendorAccounts('antigravity')).toEqual([]);
    expect(accountFolders()).toEqual([]);
  });

  test('fails and cleans up when post-login probe returns unknown with empty identity', async () => {
    const { mgr, signIn, accountFolders } = createAntigravityRunner({
      authStatusResult: {
        kind: 'unknown',
        detail: 'agy models ended without saying whether it is signed in',
      },
    });

    const events = await signIn();
    const terminal = events.at(-1);

    expect(terminal?.state).toBe('failed');
    expect(terminal?.error ?? '').toMatch(/verif|unknown/i);
    expect(mgr.listVendorAccounts('antigravity')).toEqual([]);
    expect(accountFolders()).toEqual([]);
  });
});
