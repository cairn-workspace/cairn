import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNNER_ACCOUNT_VENDORS,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

type Login = { email: string; plan?: string } | null;

function runner(host: Login) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-same-identity-'));
  dirs.push(home);
  const stores = new Map<string, Login>();
  let next: Login = null;
  const storeOf = (env: Record<string, string>) => env.CLAUDE_CONFIG_DIR ?? '';
  const noInst = { installation: async () => ({ kind: 'not_found' as const }) };
  const mgr = new RunnerAccountsManager({
    home,
    runtimes: {
      ...Object.fromEntries(RUNNER_ACCOUNT_VENDORS.map((v) => [v, noInst])),
      claude: {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: 'claude',
          version: '2.1.351',
        }),
        authStatus: async (_inst: unknown, opts: { env: Record<string, string> }) => {
          const store = storeOf(opts.env);
          const login = store === '' ? host : (stores.get(store) ?? null);
          return login === null ? { kind: 'logged_out' } : { kind: 'logged_in', account: login };
        },
        login: async (_inst: unknown, _ui: unknown, opts: { env: Record<string, string> }) => {
          stores.set(storeOf(opts.env), next);
          return { kind: 'logged_in' };
        },
      } as never,
    },
  });
  const signIn = async (login: Login) => {
    next = login;
    const events: { state: string; accountId?: string }[] = [];
    await mgr.startLogin({
      loginId: `l${Math.random()}`,
      vendor: 'claude',
      onEvent: (ev) => {
        events.push(ev as never);
      },
    });
    return events.at(-1);
  };
  const folders = () => {
    const store = join(home, 'accounts', 'claude');
    return existsSync(store) ? readdirSync(store).filter((name) => name.startsWith('acct_')) : [];
  };
  return { home, mgr, stores, signIn, folders };
}

describe('signing in to an account the machine already holds', () => {
  it('keeps an isolated import decoupled from host login without marking it system', async () => {
    const { mgr, signIn, folders } = runner({ email: 'ian@example.com' });
    const imported = await mgr.importHostLogin('claude');

    const done = await signIn({ email: 'Ian@Example.com' });

    expect(done).toMatchObject({ state: 'completed' });
    expect(mgr.listVendorAccounts('claude').every((a) => a.system !== true)).toBe(true);
    expect(folders().length).toBeGreaterThanOrEqual(1);
    expect(imported).toBeTruthy();
  });

  it('keeps the first of two sign-ins in Cairn', async () => {
    const { mgr, signIn } = runner(null);
    const first = await signIn({ email: 'ian@example.com' });

    const second = await signIn({ email: 'ian@example.com' });

    expect(second?.accountId).toBe(first?.accountId);
    expect(mgr.listVendorAccounts('claude')).toHaveLength(1);
  });

  it('adds beside one whose login ran out and leaves that one alone', async () => {
    const { mgr, stores, signIn, folders } = runner(null);
    const first = await signIn({ email: 'ian@example.com' });
    await mgr.snapshot();
    for (const store of stores.keys()) stores.set(store, null);
    vi.advanceTimersByTime(1_000);

    const second = await signIn({ email: 'ian@example.com' });

    expect(second?.accountId).not.toBe(first?.accountId);
    expect(mgr.listVendorAccounts('claude').map((a) => a.id)).toEqual([
      first?.accountId,
      second?.accountId,
    ]);
    expect(folders()).toHaveLength(2);
  });

  it('adds another person, and the same person on another plan', async () => {
    const { mgr, signIn } = runner(null);
    await signIn({ email: 'ian@example.com', plan: 'pro' });
    await signIn({ email: 'sam@example.com', plan: 'pro' });
    await signIn({ email: 'ian@example.com', plan: 'team' });

    expect(mgr.listVendorAccounts('claude')).toHaveLength(3);
  });

  it('does not mark directory_isolated imports as system or delete isolated copies on snapshot', async () => {
    const { home, mgr, stores, folders } = runner({ email: 'ian@example.com' });
    const imported = await mgr.importHostLogin('claude');
    mgr.ensureAccount('claude', 'acct_copy', 'ian@example.com');
    stores.set(join(home, 'accounts', 'claude', 'acct_copy'), { email: 'ian@example.com' });

    const snap = await mgr.snapshot();

    expect(mgr.listVendorAccounts('claude').every((a) => a.system !== true)).toBe(true);
    expect(imported).toBeTruthy();
    expect(snap.claude?.accounts.length).toBeGreaterThanOrEqual(1);
    expect(folders()).toContain('acct_copy');
  });
});
