import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_STRIPPED_ENV_KEYS } from '../src/engine/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';
import type { SessionlessRuntime } from '../src/engine/oar/sessionless.js';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';

const antigravityNotInstalled: SessionlessRuntime = {
  installation: async () => ({ kind: 'not_found' }),
  sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
  refusedSessionOptions: {},
  manualCompaction: { kind: 'unsupported', reason: 'not supported' },
  listModels: async () => ({ kind: 'ok', models: [] }),
  authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
};

const temps: string[] = [];
function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 's119-accounts-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s119 RunnerAccountsManager', () => {
  it('manages explicit accounts without a system default slot and persists state.json with 0600', async () => {
    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    expect(mgr.listVendorAccounts('codex')).toEqual([]);
    expect(mgr.activeAccountId('codex')).toBeNull();
    expect(mgr.resolveLaunchEnv('codex')).toBeNull();

    const added = mgr.ensureAccount('codex', 'work', 'Work Codex');
    expect(added.id).toBe('work');
    expect(mgr.activeAccountId('codex')).toBe('work');

    const second = mgr.ensureAccount('codex', 'personal', 'Personal Codex');
    expect(second.id).toBe('personal');

    const statePath = join(home, 'accounts', 'state.json');
    const mode = statSync(statePath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Reload from disk preserves order & accounts
    const reloaded = new RunnerAccountsManager({ home, disableHostProbes: true });
    const list = reloaded.listVendorAccounts('codex');
    expect(list.map((a) => a.id)).toEqual(['work', 'personal']);
    expect(list[0]?.label).toBe('Work Codex');

    reloaded.patchAccount('codex', 'work', { label: 'Work 2', paused: true });
    reloaded.setOrder('codex', ['personal', 'work']);
    const afterOrder = reloaded.listVendorAccounts('codex');
    expect(afterOrder.map((a) => a.id)).toEqual(['personal', 'work']);
    expect(afterOrder[1]?.label).toBe('Work 2');
    expect(afterOrder[1]?.paused).toBe(true);

    reloaded.setActive('codex', 'work');
    expect(reloaded.activeAccountId('codex')).toBe('work');

    // Deleting active account promotes the next managed account, then null when none remain
    expect(await reloaded.deleteAccount('codex', 'work')).toBe(true);
    expect(reloaded.activeAccountId('codex')).toBe('personal');
    expect(await reloaded.deleteAccount('codex', 'personal')).toBe(true);
    expect(reloaded.activeAccountId('codex')).toBeNull();
    expect(reloaded.listVendorAccounts('codex')).toEqual([]);
  });

  it('isolates per-vendor account dirs and strips ambient Claude API keys in createRuntimeEnvResolver', async () => {
    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('claude', 'pro-2', 'Claude Pro 2');
    mgr.setActive('claude', 'pro-2');
    mgr.ensureAccount('opencode', 'oc-2', 'OpenCode 2');
    mgr.setActive('opencode', 'oc-2');

    const resolveEnv = createRuntimeEnvResolver({
      home,
      accounts: mgr,
      fetchCredential: async () => ({
        env: {},
        allowedProviderIds: [],
      }),
    });

    const claudeEnv = await resolveEnv({
      runtime: 'claude',
      accountId: undefined,
      sessionId: 'sess-1',
      runEpoch: 1,
      dispatchedEnv: {
        ANTHROPIC_API_KEY: 'sk-ant-should-strip',
        ANTHROPIC_AUTH_TOKEN: 'tok-should-strip',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-should-strip',
        AWS_BEARER_TOKEN_BEDROCK: 'aws-should-strip',
        KEEP_ME: 'yes',
      },
    });
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe(join(home, 'accounts', 'claude', 'pro-2'));
    for (const key of CLAUDE_STRIPPED_ENV_KEYS) {
      expect(claudeEnv[key]).toBe('');
    }

    const opencodeLaunch = mgr.resolveLaunchEnv('opencode');
    expect(opencodeLaunch).not.toBeNull();
    expect(opencodeLaunch?.accountId).toBe('oc-2');
    expect(opencodeLaunch?.env.XDG_DATA_HOME).toBe(
      join(home, 'accounts', 'opencode', 'oc-2', 'data'),
    );
    expect(opencodeLaunch?.env.XDG_STATE_HOME).toBe(
      join(home, 'accounts', 'opencode', 'oc-2', 'state'),
    );
    expect(opencodeLaunch?.env.XDG_CONFIG_HOME).toBe(
      join(home, 'accounts', 'opencode', 'oc-2', 'config'),
    );
  });

  it('switching active account routes next worker /proc/<pid>/environ to new dir while running worker keeps old dir', async () => {
    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('codex', 'acct-a', 'Codex A');
    mgr.ensureAccount('codex', 'acct-b', 'Codex B');
    mgr.setActive('codex', 'acct-a');

    const envA = { ...process.env, ...mgr.resolveLaunchEnv('codex')?.env };
    const childA = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { env: envA });
    try {
      // Switch active while childA is still running
      mgr.setActive('codex', 'acct-b');
      const envB = { ...process.env, ...mgr.resolveLaunchEnv('codex')?.env };
      const childB = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { env: envB });
      try {
        expect(childA.pid).toBeDefined();
        expect(childB.pid).toBeDefined();
        if (process.platform === 'linux' && childA.pid && childB.pid) {
          await Promise.all([once(childA, 'spawn'), once(childB, 'spawn')]);
          const environOf = (pid: number) => readFileSync(`/proc/${pid}/environ`, 'utf8');
          await vi.waitFor(() => {
            expect(environOf(childA.pid as number)).toContain(
              `CODEX_HOME=${join(home, 'accounts', 'codex', 'acct-a')}`,
            );
            expect(environOf(childB.pid as number)).toContain(
              `CODEX_HOME=${join(home, 'accounts', 'codex', 'acct-b')}`,
            );
          });
        } else {
          expect(envA.CODEX_HOME).toBe(join(home, 'accounts', 'codex', 'acct-a'));
          expect(envB.CODEX_HOME).toBe(join(home, 'accounts', 'codex', 'acct-b'));
        }
      } finally {
        childB.kill('SIGKILL');
      }
    } finally {
      childA.kill('SIGKILL');
    }
  });

  it('patchAccount with model stores per-model holds without marking account-level limitedUntil', () => {
    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({ home });
    mgr.ensureAccount('codebuddy', 'cb-1', 'CodeBuddy');
    const future = Date.now() + 3_600_000;
    const patched = mgr.patchAccount('codebuddy', 'cb-1', {
      model: 'codebuddy/Hy4.1-Flash',
      limitedUntil: future,
      cooldownUntil: future,
    });
    expect(patched.limitedUntil).toBeUndefined();
    expect(patched.cooldownUntil).toBeUndefined();
    expect(patched.modelHolds?.['hy4.1-flash']?.limitedUntil).toBe(future);
    expect(patched.modelHolds?.hy4).toBeUndefined();

    const cleared = mgr.patchAccount('codebuddy', 'cb-1', {
      model: 'hy4.1-flash',
      limitedUntil: null,
      cooldownUntil: null,
    });
    expect(cleared.modelHolds).toBeUndefined();
  });

  it('lets antigravity hold a second account on one runner: a fresh login starts in its own store', async () => {
    const home = makeTempHome();
    const mgr = new RunnerAccountsManager({
      home,
      disableHostProbes: true,
      runtimes: { antigravity: antigravityNotInstalled },
    });
    mgr.ensureAccount('antigravity', 'agy-1', 'Agy Primary');

    const events: string[] = [];
    await mgr.startLogin({
      loginId: 'login-agy-2',
      vendor: 'antigravity',
      onEvent: (ev) => {
        events.push(ev.state);
      },
    });

    expect(events[0]).toBe('starting');
  });
});
