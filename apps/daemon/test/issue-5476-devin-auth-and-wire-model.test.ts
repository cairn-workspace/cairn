import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, UtcInstant } from '@botiverse/oar';
import { devinWireModel, devinWireModelAtEffort } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-issue-5476-'));
  tempDirs.push(dir);
  return dir;
}

const CLI_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/devin',
  version: '3000.17.20',
};

function makeRuntime(overrides: Partial<SessionlessRuntime> = {}): SessionlessRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
    sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: { kind: 'unsupported', reason: 'not supported' },
    listModels: async () => ({ kind: 'ok', models: [] }),
    authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
    ...overrides,
  };
}

function allStubRuntimes(
  overrides: Partial<
    Record<
      'claude' | 'codex' | 'devin' | 'opencode' | 'antigravity' | 'codebuddy',
      RunnerAccountRuntime
    >
  >,
) {
  return {
    claude: makeRuntime(),
    codex: makeRuntime(),
    devin: makeRuntime(),
    opencode: makeRuntime(),
    antigravity: makeRuntime(),
    codebuddy: makeRuntime(),
    ...overrides,
  };
}

describe('issue #5476: Devin unreadable credentials failover & canonical ACP wire model IDs', () => {
  test('unreadable legacy Devin credentials.toml is never overridden to signed-in and fails over to healthy account', async () => {
    const home = makeTempHome();
    const staticCredDir = join(home, 'accounts', 'devin', 'static-devin', 'data', 'devin');
    mkdirSync(staticCredDir, { recursive: true });
    writeFileSync(
      join(staticCredDir, 'credentials.toml'),
      'api_token = "devin-session-token$legacy-unreadable"\n',
      'utf8',
    );

    const devinStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => CLI_INSTALL,
      authStatus: async (_inst, opts) => {
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_healthy')) {
          return {
            kind: 'logged_in',
            source: 'devin auth status',
            account: { email: 'team@example.com', plan: 'Teams' },
          };
        }
        return {
          kind: 'unknown',
          source: 'devin auth status',
          detail: 'devin auth status reported unreadable stored credentials',
        };
      },
      listModels: async (_inst, opts) => {
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_healthy')) {
          return {
            kind: 'ok',
            models: [
              { id: 'swe-2-1-medium', displayName: 'SWE-2.1' },
              { id: 'swe-2-high', displayName: 'SWE-2' },
            ],
          };
        }
        throw new Error(
          'Failed to list Devin models: devin auth status reported unreadable stored credentials',
        );
      },
    });

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: allStubRuntimes({ devin: devinStub }),
    });
    mgr.ensureAccount('devin', 'static-devin', 'Devin');
    mgr.setActive('devin', 'static-devin');
    mgr.ensureAccount('devin', 'acct_healthy', 'Devin Teams');

    const snap = await mgr.snapshot();
    const devinSnap = snap.devin!;
    expect(devinSnap.accounts.find((a) => a.id === 'static-devin')?.state).toBe('signed-out');
    expect(devinSnap.accounts.find((a) => a.id === 'acct_healthy')?.state).toBe('signed-in');
    expect(devinSnap.activeAccountId).toBe('acct_healthy');
    expect(mgr.resolveLaunchEnv('devin')?.accountId).toBe('acct_healthy');
  });

  test('listModels rejection marks any vendor account signed-out while timeout preserves signed-in', async () => {
    const home = makeTempHome();
    const codexStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => CLI_INSTALL,
      authStatus: async (_inst, opts) => {
        const codexHome = opts?.env?.CODEX_HOME ?? '';
        const email = codexHome.includes('acct_slow')
          ? 'slow@example.com'
          : codexHome.includes('acct_revoked')
            ? 'revoked@example.com'
            : 'ok@example.com';
        return {
          kind: 'logged_in',
          source: 'cli',
          account: { email },
        };
      },
      listModels: async (_inst, opts) => {
        const codexHome = opts?.env?.CODEX_HOME ?? '';
        if (codexHome.includes('acct_revoked')) {
          throw new Error('Unauthorized: credentials rejected');
        }
        if (codexHome.includes('acct_slow')) {
          return await new Promise(() => {});
        }
        return { kind: 'ok', models: [{ id: 'gpt-5', displayName: 'GPT-5' }] };
      },
    });

    const mgr = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 60,
      runtimes: allStubRuntimes({ codex: codexStub }),
    });
    mgr.ensureAccount('codex', 'acct_revoked', 'Revoked');
    mgr.setActive('codex', 'acct_revoked');
    mgr.ensureAccount('codex', 'acct_ok', 'Healthy');
    mgr.ensureAccount('codex', 'acct_slow', 'Slow');

    const snap = await mgr.snapshot();
    const codexSnap = snap.codex!;
    expect(codexSnap.accounts.find((a) => a.id === 'acct_revoked')?.state).toBe('signed-out');
    expect(codexSnap.accounts.find((a) => a.id === 'acct_ok')?.state).toBe('signed-in');
    expect(codexSnap.accounts.find((a) => a.id === 'acct_slow')?.state).toBe('signed-in');
    expect(codexSnap.activeAccountId).toBe('acct_ok');
  });

  test('unknown active account fails over to verified signed-in sibling', async () => {
    const home = makeTempHome();
    const devinStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => CLI_INSTALL,
      authStatus: async (_inst, opts) => {
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_verified')) {
          return { kind: 'logged_in', source: 'devin auth status' };
        }
        return {
          kind: 'unknown',
          source: 'devin auth status',
          detail:
            'devin auth status found stored credentials and could not verify them with the server',
        };
      },
      listModels: async () => ({
        kind: 'ok',
        models: [{ id: 'swe-2-1-medium', displayName: 'SWE-2.1' }],
      }),
    });

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: allStubRuntimes({ devin: devinStub }),
    });
    mgr.ensureAccount('devin', 'acct_unverified', 'Unverified');
    mgr.setActive('devin', 'acct_unverified');
    mgr.ensureAccount('devin', 'acct_verified', 'Verified');

    const snap = await mgr.snapshot();
    expect(snap.devin?.activeAccountId).toBe('acct_verified');
  });

  test('Devin SWE models always resolve to canonical Devin ACP wire model IDs regardless of effort', () => {
    expect(devinWireModelAtEffort('devin', 'swe-2-1', 'xhigh')).toBe('swe-2-1-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2-1-xhigh', 'xhigh')).toBe('swe-2-1-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2-1', 'low')).toBe('swe-2-1-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2', 'low')).toBe('swe-2-high');
    expect(devinWireModelAtEffort('devin', 'swe-2-low', null)).toBe('swe-2-high');
    expect(devinWireModelAtEffort('devin', 'swe-2-flash', 'max')).toBe('swe-2-flash-medium');
    expect(devinWireModelAtEffort('devin', 'swe-2-flash-max', null)).toBe('swe-2-flash-medium');
    expect(devinWireModel('devin', 'swe-2-1', 'xhigh')).toBe('swe-2-1-medium');
    expect(devinWireModel('devin', 'swe-2', 'off')).toBe('swe-2-high');
  });

  test('resolveLaunchEnv keeps signed-in active account and fails over expired or paused accounts', async () => {
    const home = makeTempHome();
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const devinStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => CLI_INSTALL,
      authStatus: async (_inst, opts) => {
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_expired')) {
          return {
            kind: 'logged_in',
            source: 'devin auth status',
            account: { email: 'expired@example.com', expiresAt: expiredAt as UtcInstant },
          };
        }
        const email = xdg.includes('acct_second')
          ? 'second@example.com'
          : xdg.includes('acct_paused')
            ? 'paused@example.com'
            : 'first@example.com';
        return {
          kind: 'logged_in',
          source: 'devin auth status',
          account: { email },
        };
      },
      listModels: async () => ({
        kind: 'ok',
        models: [{ id: 'swe-2-1-medium', displayName: 'SWE-2.1' }],
      }),
    });

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: allStubRuntimes({ devin: devinStub }),
    });
    mgr.ensureAccount('devin', 'acct_first', 'First Healthy');
    mgr.ensureAccount('devin', 'acct_second', 'Second Healthy');
    mgr.ensureAccount('devin', 'acct_expired', 'Expired');
    mgr.ensureAccount('devin', 'acct_paused', 'Paused');
    mgr.patchAccount('devin', 'acct_paused', { paused: true });

    mgr.setActive('devin', 'acct_second');
    await mgr.snapshot();
    expect(mgr.resolveLaunchEnv('devin')?.accountId).toBe('acct_second');

    mgr.setActive('devin', 'acct_expired');
    expect(mgr.resolveLaunchEnv('devin')?.accountId).toBe('acct_first');

    mgr.setActive('devin', 'acct_paused');
    expect(mgr.resolveLaunchEnv('devin')?.accountId).toBe('acct_first');
  });

  test('falls back to probeDevinLocalAuth only when devin authStatus times out', async () => {
    const home = makeTempHome();
    const credDir = join(home, 'accounts', 'devin', 'acct_timeout', 'data', 'devin');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(
      join(credDir, 'credentials.toml'),
      'windsurf_api_key = "apk_user_valid_token"\napi_server_url = "https://server.example"\n',
      'utf8',
    );

    const devinStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => CLI_INSTALL,
      authStatus: async () => await new Promise(() => {}),
      listModels: async () => ({
        kind: 'ok',
        models: [{ id: 'swe-2-1-medium', displayName: 'SWE-2.1' }],
      }),
    });

    const mgr = new RunnerAccountsManager({
      home,
      probeTimeoutMs: 50,
      runtimes: allStubRuntimes({ devin: devinStub }),
    });
    mgr.ensureAccount('devin', 'acct_timeout', 'Timeout Local Creds');

    const snap = await mgr.snapshot();
    expect(snap.devin?.accounts.find((a) => a.id === 'acct_timeout')?.state).toBe('signed-in');
  });

  test('without the Devin CLI, only a credential file the CLI itself reads counts as signed in', async () => {
    const home = makeTempHome();
    const write = (account: string, body: string) => {
      const dir = join(home, 'accounts', 'devin', account, 'data', 'devin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'credentials.toml'), body, 'utf8');
    };
    write('static-devin', 'api_token = "legacy-pasted-token"\n');
    write(
      'acct_cli',
      'windsurf_api_key = "cli-written-key"\napi_server_url = "https://server.example"\n',
    );

    const mgr = new RunnerAccountsManager({ home, runtimes: allStubRuntimes({}) });
    mgr.ensureAccount('devin', 'static-devin', 'Devin 订阅');
    mgr.ensureAccount('devin', 'acct_cli', 'Devin');

    const accounts = (await mgr.snapshot()).devin?.accounts ?? [];
    expect(accounts.find((a) => a.id === 'static-devin')?.state).toBe('signed-out');
    expect(accounts.find((a) => a.id === 'acct_cli')?.state).toBe('signed-in');
  });
});
