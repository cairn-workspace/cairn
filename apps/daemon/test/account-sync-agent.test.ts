import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, LogoutResult } from '@botiverse/oar';
import {
  ACCOUNT_COPY_MODE,
  type AccountVendor,
  type MachineAccountSyncEventBody,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createAccountSyncAgent } from '../src/runtime/oar/account-sync-agent.js';
import type { SetupTokenEvents } from '../src/runtime/oar/claude-setup-token.js';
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

type SyncVendor = 'devin' | 'claude' | 'opencode';

function pair(vendor: SyncVendor): Pair {
  const sourceHome = tempDir();
  const targetHome = tempDir();
  const source = manager(sourceHome);
  const target = manager(targetHome);
  const reports: MachineAccountSyncEventBody[] = [];
  return {
    source,
    sourceHome,
    target,
    targetHome,
    reports,
    run: (opts = {}) =>
      transfer({ source, target, vendor, reports, targetMachineId: 'm-target', ...opts }),
  };
}

async function transfer(opts: {
  source: RunnerAccountsManager;
  target: RunnerAccountsManager;
  vendor: SyncVendor;
  reports: MachineAccountSyncEventBody[];
  targetMachineId: string;
  sourceAccountId?: string;
  targetAccountId?: string;
  tamper?: boolean;
  sealFor?: string;
}): Promise<MachineAccountSyncEventBody> {
  const { source, target, vendor, reports } = opts;
  const transferId = 'transfer_0123456789abcdef';
  const toTarget: MachineAccountSyncEventBody[] = [];
  const toSource: MachineAccountSyncEventBody[] = [];
  const targetAgent = createAccountSyncAgent({
    machineId: opts.targetMachineId,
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
  if (key?.kind !== 'key') return key ?? { kind: 'failed', transferId, failure: 'check-failed' };
  await sourceAgent(
    event({
      type: 'machine.account.sync.export',
      transferId,
      vendor,
      accountId: opts.sourceAccountId ?? 'acct_src',
      targetMachineId: opts.sealFor ?? opts.targetMachineId,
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
      accountId: opts.targetAccountId ?? 'acct_dst',
      sealed: { ...sealed.sealed, ct },
    }),
  );
  return toTarget.at(-1) ?? { kind: 'failed', transferId, failure: 'check-failed' };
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

  test('authorizing Claude keeps the new token beside the source login and reports no token', async () => {
    const home = tempDir();
    const accounts = manager(home);
    accounts.ensureAccount('claude', 'acct_src', 'me@example.com');
    const reports: MachineAccountSyncEventBody[] = [];
    const codes: string[] = [];
    let session: SetupTokenEvents | undefined;
    const agent = createAccountSyncAgent({
      machineId: 'm-source',
      accounts,
      report: async (body) => {
        reports.push(body);
      },
      startSetupToken: async (events) => {
        session = events;
        return { submitCode: (code) => codes.push(code), cancel: () => {} };
      },
    });
    const authorizeId = 'authorize_0123456789abcdef';
    const url = 'https://claude.ai/oauth/authorize?code=true&state=abc';

    await agent({
      type: 'machine.account.sync.authorize.start',
      authorizeId,
      vendor: 'claude',
      accountId: 'acct_src',
    });
    session?.onUrl(url);
    await agent({ type: 'machine.account.sync.authorize.code', authorizeId, code: 'PASTED-CODE' });
    session?.onToken(TOKEN);

    expect(codes).toEqual(['PASTED-CODE']);
    expect(reports).toEqual([
      { kind: 'authorize-url', authorizeId, url },
      { kind: 'authorized', authorizeId },
    ]);
    expect(
      readFileSync(join(home, 'accounts', 'claude', 'acct_src', 'share-token'), 'utf8').trim(),
    ).toBe(TOKEN);
    expect(accounts.resolveLaunchEnv('claude')?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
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
});

const SHARED_CREDENTIAL: Record<SyncVendor, string> = {
  claude: TOKEN,
  devin: 'windsurf_api_key = "shared-devin-key"\n',
  opencode: '[{"provider":"opencode-go","key":"shared-opencode-key"}]',
};

const COPIED_VENDORS = (Object.keys(ACCOUNT_COPY_MODE) as AccountVendor[]).filter(
  (vendor) => ACCOUNT_COPY_MODE[vendor] !== 'sign-in',
);

function storedCredentialPath(vendor: SyncVendor, env: Record<string, string | null> = {}) {
  if (vendor === 'claude') return join(env.CLAUDE_CONFIG_DIR ?? '/nowhere', '.credentials.json');
  if (vendor === 'devin') return join(env.XDG_DATA_HOME ?? '/nowhere', 'devin', 'credentials.toml');
  return join(env.XDG_DATA_HOME ?? '/nowhere', 'opencode', 'fake-auth.json');
}

function revokingVendors(home: string) {
  const revoked = new Set<string>();
  const stored = (vendor: SyncVendor, env?: Record<string, string | null>) => {
    const file = storedCredentialPath(vendor, env);
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined;
  };
  const signedIn = (vendor: SyncVendor, env?: Record<string, string | null>) =>
    [stored(vendor, env), vendor === 'claude' ? env?.CLAUDE_CODE_OAUTH_TOKEN : undefined].some(
      (credential) =>
        typeof credential === 'string' && credential !== '' && !revoked.has(credential),
    );
  const logout =
    (vendor: SyncVendor) =>
    async (
      _inst: AvailableInstallation,
      opts?: { env?: Record<string, string | null> },
    ): Promise<LogoutResult> => {
      const credential = stored(vendor, opts?.env);
      if (credential !== undefined) {
        revoked.add(credential);
        rmSync(storedCredentialPath(vendor, opts?.env), { force: true });
      }
      return signedIn(vendor, opts?.env)
        ? { kind: 'failed', reason: 'still_logged_in' }
        : { kind: 'logged_out' };
    };
  const cli = join(home, 'opencode');
  writeFileSync(
    cli,
    [
      '#!/bin/sh',
      'f="$XDG_DATA_HOME/opencode/fake-auth.json"',
      'if [ "$1 $2" = "auth export" ]; then if [ -f "$f" ]; then cat "$f"; else echo "[]"; fi; exit 0; fi',
      'if [ "$1 $2" = "auth import" ]; then mkdir -p "$(dirname "$f")"; cat > "$f"; exit 0; fi',
      'exit 1',
      '',
    ].join('\n'),
  );
  chmodSync(cli, 0o755);
  const vendorRuntime = (vendor: SyncVendor, command: string) =>
    Object.assign(
      runtime({
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command,
          version: '2.4.1',
        }),
        authStatus: async (_inst, opts) =>
          signedIn(vendor, opts?.env)
            ? { kind: 'logged_in', source: 'cli', account: { email: 'me@example.com' } }
            : { kind: 'logged_out', source: 'cli' },
      }),
      { logout: logout(vendor) },
    );
  const runner = (name: string) => {
    const runnerHome = join(home, name);
    mkdirSync(runnerHome);
    return new RunnerAccountsManager({
      home: runnerHome,
      runtimes: {
        claude: vendorRuntime('claude', '/bin/false'),
        codex: runtime(),
        devin: vendorRuntime('devin', '/bin/false'),
        opencode: vendorRuntime('opencode', cli),
        antigravity: runtime(),
        codebuddy: runtime(),
      },
      probeOpencodeAuth: async (_inst, env) =>
        signedIn('opencode', env)
          ? { kind: 'logged_in', account: { displayName: 'OpenCode Go' } }
          : { kind: 'logged_out' },
    });
  };
  return { revoked, runner, home };
}

function signInWhereItStarted(
  mgr: RunnerAccountsManager,
  runnerHome: string,
  vendor: SyncVendor,
): void {
  mgr.ensureAccount(vendor, 'acct_src', 'me@example.com');
  const dir = join(runnerHome, 'accounts', vendor, 'acct_src');
  const env: Record<string, string> =
    vendor === 'claude' ? { CLAUDE_CONFIG_DIR: dir } : { XDG_DATA_HOME: join(dir, 'data') };
  const file = storedCredentialPath(vendor, env);
  mkdirSync(join(file, '..'), { recursive: true });
  if (vendor === 'claude') {
    writeFileSync(file, 'own-login-where-it-started');
    mgr.keepClaudeShareToken('acct_src', SHARED_CREDENTIAL.claude);
  } else {
    writeFileSync(file, SHARED_CREDENTIAL[vendor]);
  }
}

const signedInIds = async (mgr: RunnerAccountsManager, vendor: SyncVendor) =>
  ((await mgr.snapshot())[vendor]?.accounts ?? [])
    .filter((row) => row.state === 'signed-in')
    .map((row) => row.id);

describe('removing a synced account from one runner', () => {
  test('covers every vendor Cairn copies between runners', () => {
    expect(COPIED_VENDORS.sort()).toEqual(Object.keys(SHARED_CREDENTIAL).sort());
  });

  test.each(
    (Object.keys(SHARED_CREDENTIAL) as SyncVendor[]).flatMap((vendor) => [
      { vendor, mini: 'signed in there' as const },
      { vendor, mini: 'got a copy' as const },
    ]),
  )(
    '$vendor removed from the Mac mini that $mini: tw-dev and the MacBook keep working',
    async ({ vendor, mini }) => {
      const world = revokingVendors(tempDir());
      const runners = {
        mini: world.runner('mini'),
        twdev: world.runner('twdev'),
        macbook: world.runner('macbook'),
      };
      const origin = mini === 'signed in there' ? 'mini' : 'macbook';
      signInWhereItStarted(runners[origin], join(world.home, origin), vendor);
      for (const name of Object.keys(runners) as (keyof typeof runners)[]) {
        if (name === origin) continue;
        expect(
          await transfer({
            source: runners[origin],
            target: runners[name],
            vendor,
            reports: [],
            targetMachineId: `m-${name}`,
          }),
        ).toMatchObject({ kind: 'imported' });
      }
      for (const mgr of Object.values(runners))
        expect(await signedInIds(mgr, vendor)).toHaveLength(1);

      const [onMini] = await signedInIds(runners.mini, vendor);
      await runners.mini.deleteAccount(vendor, onMini ?? '');

      expect(await signedInIds(runners.mini, vendor)).toEqual([]);
      expect(await signedInIds(runners.twdev, vendor)).toHaveLength(1);
      expect(await signedInIds(runners.macbook, vendor)).toHaveLength(1);
      expect(world.revoked.has(SHARED_CREDENTIAL[vendor].trim())).toBe(false);
    },
  );
});
