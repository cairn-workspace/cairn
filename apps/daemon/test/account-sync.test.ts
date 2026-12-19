import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import type { MachineAccountSyncEventBody } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createAccountSyncAgent } from '../src/runtime/oar/account-sync-agent.js';
import {
  AccountSyncError,
  writeSecretInsideAccount,
} from '../src/runtime/oar/account-sync-material.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';
import type { MachineAccountSyncStreamEvent } from '../src/runtime/oar/worker-stream.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-account-sync-'));
  temps.push(dir);
  return dir;
}

const CLI: AvailableInstallation = { kind: 'available', via: 'executable', command: '/bin/false' };
const TOML = 'windsurf_api_key = "dummy-key-for-sync-test"\n';
const TOKEN = `sk-ant-oat01-${'a'.repeat(40)}`;

function runtime(overrides: Partial<SessionlessRuntime> = {}): SessionlessRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
    sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: { kind: 'unsupported', reason: 'not supported' },
    listModels: async () => ({ kind: 'ok', models: [{ id: 'm', displayName: 'M' }] }),
    authStatus: async () => ({ kind: 'logged_out', source: 'cli' }),
    ...overrides,
  };
}

const devin = runtime({
  installation: async () => CLI,
  authStatus: async (_inst, opts) => {
    const file = join(opts?.env?.XDG_DATA_HOME ?? '/nowhere', 'devin', 'credentials.toml');
    return existsSync(file) && readFileSync(file, 'utf8').includes('windsurf_api_key')
      ? { kind: 'logged_in', source: 'cli', account: { email: 'me@example.com' } }
      : { kind: 'logged_out', source: 'cli' };
  },
});

const claude = runtime({
  installation: async () => CLI,
  authStatus: async (_inst, opts) =>
    opts?.env?.CLAUDE_CODE_OAUTH_TOKEN === TOKEN ||
    (opts?.env?.CLAUDE_CONFIG_DIR ?? '').endsWith('acct_src')
      ? { kind: 'logged_in', source: 'cli' }
      : { kind: 'logged_out', source: 'cli' },
});

function manager(home: string): RunnerAccountsManager {
  return new RunnerAccountsManager({
    home,
    runtimes: {
      claude,
      codex: runtime(),
      devin,
      opencode: runtime(),
      antigravity: runtime(),
      codebuddy: runtime(),
    },
  });
}

interface Pair {
  source: RunnerAccountsManager;
  sourceHome: string;
  target: RunnerAccountsManager;
  targetHome: string;
  reports: MachineAccountSyncEventBody[];
  run(opts?: { tamper?: boolean; sealFor?: string }): Promise<MachineAccountSyncEventBody>;
}

function pair(vendor: 'devin' | 'claude'): Pair {
  const sourceHome = tempDir();
  const targetHome = tempDir();
  const source = manager(sourceHome);
  const target = manager(targetHome);
  const reports: MachineAccountSyncEventBody[] = [];
  const transferId = 'transfer_0123456789abcdef';
  return {
    source,
    sourceHome,
    target,
    targetHome,
    reports,
    async run(opts = {}) {
      const toTarget: MachineAccountSyncEventBody[] = [];
      const toSource: MachineAccountSyncEventBody[] = [];
      const targetAgent = createAccountSyncAgent({
        machineId: 'm-target',
        accounts: target,
        report: async (body) => {
          reports.push(body);
          toTarget.push(body);
        },
      });
      const sourceAgent = createAccountSyncAgent({
        machineId: 'm-source',
        accounts: source,
        report: async (body) => {
          reports.push(body);
          toSource.push(body);
        },
      });
      const event = <T extends MachineAccountSyncStreamEvent['type']>(
        e: Extract<MachineAccountSyncStreamEvent, { type: T }>,
      ) => e;
      await targetAgent(event({ type: 'machine.account.sync.prepare', transferId, vendor }));
      const key = toTarget.at(-1);
      if (key?.kind !== 'key')
        return key ?? { kind: 'failed', transferId, failure: 'check-failed' };
      await sourceAgent(
        event({
          type: 'machine.account.sync.export',
          transferId,
          vendor,
          accountId: 'acct_src',
          targetMachineId: opts.sealFor ?? 'm-target',
          targetKey: key.publicKey,
        }),
      );
      const sealed = toSource.at(-1);
      if (sealed?.kind !== 'sealed')
        return sealed ?? { kind: 'failed', transferId, failure: 'check-failed' };
      const ct = opts.tamper
        ? `${sealed.sealed.ct.slice(0, 10)}${sealed.sealed.ct[10] === 'A' ? 'B' : 'A'}${sealed.sealed.ct.slice(11)}`
        : sealed.sealed.ct;
      await targetAgent(
        event({
          type: 'machine.account.sync.import',
          transferId,
          vendor,
          accountId: 'acct_dst',
          sealed: { ...sealed.sealed, ct },
        }),
      );
      return toTarget.at(-1) ?? { kind: 'failed', transferId, failure: 'check-failed' };
    },
  };
}

async function seedDevin(mgr: RunnerAccountsManager, home: string) {
  mgr.ensureAccount('devin', 'acct_src', 'Devin');
  const dir = join(home, 'accounts', 'devin', 'acct_src', 'data', 'devin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'credentials.toml'), TOML);
  await mgr.snapshot();
}

describe('runner account sync', () => {
  test('a Devin login reaches the target sealed, lands 0600 and signs the target in', async () => {
    const p = pair('devin');
    await seedDevin(p.source, p.sourceHome);

    expect(await p.run()).toEqual({ kind: 'imported', transferId: 'transfer_0123456789abcdef' });

    const file = join(
      p.targetHome,
      'accounts',
      'devin',
      'acct_dst',
      'data',
      'devin',
      'credentials.toml',
    );
    expect(readFileSync(file, 'utf8')).toBe(TOML);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const snap = await p.target.snapshot();
    expect(snap.devin?.accounts).toEqual([
      expect.objectContaining({ id: 'acct_dst', state: 'signed-in', identity: 'me@example.com' }),
    ]);
    expect(JSON.stringify(p.reports)).not.toContain('dummy-key-for-sync-test');
  });

  test('a tampered ciphertext is refused and nothing is written', async () => {
    const p = pair('devin');
    await seedDevin(p.source, p.sourceHome);

    expect(await p.run({ tamper: true })).toMatchObject({
      kind: 'failed',
      failure: 'check-failed',
    });
    expect(existsSync(join(p.targetHome, 'accounts', 'devin', 'acct_dst'))).toBe(false);
    expect((await p.target.snapshot()).devin?.accounts).toEqual([]);
  });

  test('a payload sealed for another runner does not open here', async () => {
    const p = pair('devin');
    await seedDevin(p.source, p.sourceHome);

    expect(await p.run({ sealFor: 'm-someone-else' })).toMatchObject({
      kind: 'failed',
      failure: 'check-failed',
    });
    expect((await p.target.snapshot()).devin?.accounts).toEqual([]);
  });

  test('a source without the login reports it signed out', async () => {
    const p = pair('devin');
    p.source.ensureAccount('devin', 'acct_src', 'me@example.com');

    expect(await p.run()).toMatchObject({ kind: 'failed', failure: 'source-signed-out' });
  });

  test('a Claude token kept on the source launches the target with it', async () => {
    const p = pair('claude');
    p.source.ensureAccount('claude', 'acct_src', 'me@example.com');
    p.source.keepClaudeShareToken('acct_src', TOKEN);

    expect(await p.run()).toMatchObject({ kind: 'imported' });
    expect(p.target.resolveLaunchEnv('claude')?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    await p.source.snapshot();
    const sourceLaunch = p.source.resolveLaunchEnv('claude');
    expect(sourceLaunch?.accountId).toBe('acct_src');
    expect(sourceLaunch?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(JSON.stringify(p.reports)).not.toContain(TOKEN);
  });

  test('secrets are written only inside the account folder', () => {
    const root = tempDir();
    const account = join(root, 'acct');
    const outside = join(root, 'outside');
    mkdirSync(account);
    mkdirSync(outside);

    expect(() => writeSecretInsideAccount(account, join(account, '..', 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    expect(() => writeSecretInsideAccount(account, join(outside, 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    symlinkSync(outside, join(account, 'linked'));
    expect(() => writeSecretInsideAccount(account, join(account, 'linked', 'escape'), 'x')).toThrow(
      AccountSyncError,
    );
    symlinkSync(join(outside, 'target'), join(account, 'file-link'));
    expect(() => writeSecretInsideAccount(account, join(account, 'file-link'), 'x')).toThrow(
      AccountSyncError,
    );
    expect(existsSync(join(outside, 'escape'))).toBe(false);
    expect(existsSync(join(outside, 'target'))).toBe(false);

    writeSecretInsideAccount(account, join(account, 'data', 'secret'), 'ok');
    expect(readFileSync(join(account, 'data', 'secret'), 'utf8')).toBe('ok');
  });
});
