import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RunnerAccountsManager,
  removeAccountDirInsideStore,
} from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function hostSignedInAs(email: string) {
  const calls = { login: 0 };
  return {
    calls,
    runtime: {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: 'claude',
        version: '2.1.351',
      }),
      authStatus: async () => ({ kind: 'logged_in' as const, account: { email } }),
      login: async () => {
        calls.login += 1;
        return { kind: 'failed' as const, reason: 'browser needed' };
      },
    },
  };
}

function managerWithCopy(label: string, host: ReturnType<typeof hostSignedInAs>) {
  const home = makeTempDir('migrate-cairn-home-');
  const mgr = new RunnerAccountsManager({ home, runtimes: { claude: host.runtime as never } });
  mgr.ensureAccount('claude', 'acct_copy', label);
  const dir = join(home, 'accounts', 'claude', 'acct_copy');
  writeFileSync(join(dir, 'history.jsonl'), 'copied session history\n');
  return { home, mgr, dir };
}

describe('an imported copy of the host login', () => {
  it('stays isolated on start even when its identity matches the host login', async () => {
    const host = hostSignedInAs('ian@example.com');
    const { mgr, dir } = managerWithCopy('Ian@Example.com', host);

    const entry = (await mgr.snapshot()).claude?.accounts[0];

    expect(entry?.id).toBe('acct_copy');
    expect(entry?.state).toBe('signed-in');
    expect(mgr.resolveLaunchEnv('claude')).toEqual({
      accountId: 'acct_copy',
      env: { CLAUDE_CONFIG_DIR: dir },
    });
    expect(existsSync(dir)).toBe(true);
  });

  it('stays isolated on start when neither the host login nor the copy has any identity', async () => {
    const host = hostSignedInAs('ian@example.com');
    host.runtime.authStatus = (async () => ({ kind: 'logged_in' as const })) as never;
    const { mgr, dir } = managerWithCopy('Claude', host);
    await mgr.snapshot();
    expect(mgr.resolveLaunchEnv('claude')?.env).toEqual({ CLAUDE_CONFIG_DIR: dir });
    expect(existsSync(dir)).toBe(true);
  });

  it('sweeps a leftover dir of an account that is already the system login', async () => {
    const host = hostSignedInAs('ian@example.com');
    const home = makeTempDir('migrate-cairn-home-');
    const mgr = new RunnerAccountsManager({ home, runtimes: { cursor: host.runtime as never } });
    mgr.ensureAccount('cursor', 'acct_copy', 'ian@example.com');
    await mgr.startLogin({
      loginId: 'adopt-system-1',
      vendor: 'cursor',
      accountId: 'acct_copy',
      onEvent: () => {},
    });
    const leftover = join(home, 'accounts', 'cursor', 'acct_copy');
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'late-write'), 'x');

    const restarted = new RunnerAccountsManager({
      home,
      runtimes: { cursor: host.runtime as never },
    });
    await restarted.snapshot();

    expect(existsSync(leftover)).toBe(false);
  });

  it('is kept untouched when its identity differs from the host login', async () => {
    const host = hostSignedInAs('ian@example.com');
    const { mgr, dir } = managerWithCopy('someone-else@example.com', host);

    await mgr.snapshot();

    expect(mgr.resolveLaunchEnv('claude')?.env.CLAUDE_CONFIG_DIR).toBe(dir);
    expect(readFileSync(join(dir, 'history.jsonl'), 'utf8')).toContain('copied');
  });

  it('is switched to the host login by 重新登录 without opening a browser', async () => {
    const host = hostSignedInAs('ian@example.com');
    const home = makeTempDir('migrate-cairn-home-');
    const mgr = new RunnerAccountsManager({ home, runtimes: { cursor: host.runtime as never } });
    mgr.ensureAccount('cursor', 'acct_copy', 'ian@example.com');
    const dir = join(home, 'accounts', 'cursor', 'acct_copy');
    writeFileSync(join(dir, 'history.jsonl'), 'copied session history\n');
    const events: Array<{ state: string; accountId?: string }> = [];

    await mgr.startLogin({
      loginId: 'relogin-1',
      vendor: 'cursor',
      accountId: 'acct_copy',
      onEvent: (ev) => {
        events.push(ev as never);
      },
    });

    expect(host.calls.login).toBe(0);
    expect(events.map((e) => e.state)).toEqual(['completed']);
    expect(mgr.resolveLaunchEnv('cursor')?.env).toEqual({});
    expect(existsSync(dir)).toBe(false);
  });
});

describe('removeAccountDirInsideStore', () => {
  it.skipIf(process.getuid?.() === 0)(
    'reports false instead of throwing when the dir cannot be emptied',
    () => {
      const home = makeTempDir('rm-home-');
      const dir = join(home, 'accounts', 'claude', 'acct_busy');
      mkdirSync(join(dir, 'inner'), { recursive: true });
      writeFileSync(join(dir, 'inner', 'f'), 'x');
      chmodSync(join(dir, 'inner'), 0o500);
      try {
        expect(removeAccountDirInsideStore(home, 'claude', 'acct_busy')).toBe(false);
      } finally {
        chmodSync(join(dir, 'inner'), 0o700);
      }
    },
  );

  it('removes an account dir under the store root', () => {
    const home = makeTempDir('rm-home-');
    const dir = join(home, 'accounts', 'claude', 'acct_a');
    mkdirSync(dir, { recursive: true });
    expect(removeAccountDirInsideStore(home, 'claude', 'acct_a')).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses ids that climb out of the store and a dir that is a link to elsewhere', () => {
    const home = makeTempDir('rm-home-');
    const outside = makeTempDir('rm-outside-');
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    mkdirSync(join(home, 'accounts', 'claude'), { recursive: true });
    symlinkSync(outside, join(home, 'accounts', 'claude', 'acct_link'), 'dir');

    expect(removeAccountDirInsideStore(home, 'claude', '../../..')).toBe(false);
    expect(removeAccountDirInsideStore(home, 'claude', 'acct_link')).toBe(false);
    expect(removeAccountDirInsideStore(home, 'claude', '')).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });
});
