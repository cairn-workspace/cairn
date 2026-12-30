import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AccountUsageReadOptions,
  type AccountUsageSnapshot,
  type AccountUsageWindow,
  type AvailableInstallation,
  type LoginResult,
  type UtcInstant,
  utcInstantFromDate,
} from '@botiverse/oar';
import { machineAccountsCapabilitiesSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { buildOarRunnerPresenceCapabilities } from '../src/engine/machine-oar-runner/capabilities.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoInstant(value: string): UtcInstant {
  const parsed = utcInstantFromDate(new Date(value));
  if (parsed === null) {
    throw new Error(`invalid test instant: ${value}`);
  }
  return parsed;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createUnavailableRuntime(): RunnerAccountRuntime {
  return {
    installation: async () => ({ kind: 'not_found' }),
  };
}

function createMockVendorRuntime(handlers: {
  readonly accountUsage: (
    installation: AvailableInstallation,
    options?: AccountUsageReadOptions,
  ) => Promise<AccountUsageSnapshot>;
  readonly authStatus?: RunnerAccountRuntime['authStatus'];
  readonly listModels?: RunnerAccountRuntime['listModels'];
  readonly login?: () => Promise<LoginResult>;
}): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/mock-cli',
      version: '1.0.0',
    }),
    authStatus:
      handlers.authStatus ??
      (async (_installation, opts) =>
        opts?.env?.CLAUDE_CONFIG_DIR === undefined && opts?.env?.CODEX_HOME === undefined
          ? { kind: 'logged_out' as const, source: 'mock' }
          : { kind: 'logged_in' as const, source: 'mock' }),
    accountUsage: handlers.accountUsage,
    ...(handlers.listModels !== undefined ? { listModels: handlers.listModels } : {}),
    ...(handlers.login !== undefined
      ? {
          login: async () => await handlers.login!(),
        }
      : {}),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RunnerAccountsManager usage.updatedAt timestamp stability', () => {
  test('preserves usage.updatedAt and byte-identical snapshot when repeated probes return unchanged usage', async () => {
    const home = makeTempDir('cairn-usage-stable-');
    let clock = 1_700_000_000_000;
    const resetFiveHour = isoInstant('2026-12-12T23:00:00.000Z');
    const unavailable = createUnavailableRuntime();

    const claudeRuntime = createMockVendorRuntime({
      accountUsage: async () => ({
        kind: 'available',
        plan: 'pro',
        email: 'owner@example.com',
        rateLimited: false,
        windows: [
          {
            id: 'five_hour',
            label: '5h',
            durationMs: 18_000_000,
            scope: { kind: 'account' },
            usedRatio: 0.25,
            resetsAt: resetFiveHour,
          },
        ],
      }),
    });

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: claudeRuntime,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const snap1 = await mgr.snapshot();
    const parsed1 = machineAccountsCapabilitiesSchema.parse(snap1);
    expect(parsed1.claude?.accounts[0]?.usage?.updatedAt).toBe(1_700_000_000_000);

    clock += 30_000;
    const snap2 = await mgr.snapshot();
    const parsed2 = machineAccountsCapabilitiesSchema.parse(snap2);
    expect(parsed2.claude?.accounts[0]?.usage?.updatedAt).toBe(1_700_000_000_000);
    expect(JSON.stringify(snap2)).toBe(JSON.stringify(snap1));
  });

  test('advances usage.updatedAt when utilization, resetsAt, plan, rateLimited, window set, or email changes', async () => {
    const home = makeTempDir('cairn-usage-changes-');
    const unavailable = createUnavailableRuntime();
    const t1 = 1_700_000_001_000;
    const t2 = 1_700_000_031_000;
    const t3 = 1_700_000_061_000;
    const t4 = 1_700_000_091_000;
    const t5 = 1_700_000_121_000;
    const t6 = 1_700_000_151_000;
    const t7 = 1_700_000_181_000;
    const t8 = 1_700_000_211_000;
    let clock = t1;

    let currentUsage: AccountUsageSnapshot = {
      kind: 'available',
      plan: 'pro',
      email: 'first@example.com',
      rateLimited: false,
      windows: [
        {
          id: 'five_hour',
          label: '5h',
          durationMs: 18_000_000,
          scope: { kind: 'account' },
          usedRatio: 0.25,
          resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
        },
      ],
    };

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({ accountUsage: async () => currentUsage }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t1);

    clock = t2;
    currentUsage = {
      ...currentUsage,
      windows: [{ ...currentUsage.windows[0]!, usedRatio: 0.26 }],
    };
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t2);

    clock = t3;
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t2);

    clock = t4;
    currentUsage = {
      ...currentUsage,
      windows: [
        {
          ...currentUsage.windows[0]!,
          resetsAt: isoInstant('2026-12-13T04:00:00.000Z'),
        },
      ],
    };
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t4);

    clock = t5;
    currentUsage = { ...currentUsage, plan: 'max' };
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t5);

    clock = t6;
    currentUsage = { ...currentUsage, rateLimited: true };
    const snap6 = await mgr.snapshot();
    expect(snap6.claude?.accounts[0]?.state).toBe('limited');
    expect(snap6.claude?.accounts[0]?.usage?.updatedAt).toBe(t6);

    clock = t7;
    currentUsage = {
      ...currentUsage,
      windows: [
        ...currentUsage.windows,
        {
          id: 'seven_day',
          label: '7d',
          durationMs: 604_800_000,
          scope: { kind: 'account' },
          usedRatio: 0.4,
          resetsAt: isoInstant('2026-12-19T00:00:00.000Z'),
        },
      ],
    };
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t7);

    clock = t8;
    currentUsage = { ...currentUsage, email: 'other@example.com' };
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t8);
  });

  test('retains cached usage on transient error, unavailable, or empty windows while signed-in, and clears on sign-out', async () => {
    const home = makeTempDir('cairn-usage-recovery-');
    const unavailable = createUnavailableRuntime();
    let clock = 1_700_001_000_000;
    const baseWindow: AccountUsageWindow = {
      id: 'five_hour',
      label: '5h',
      durationMs: 18_000_000,
      scope: { kind: 'account' },
      usedRatio: 0.3,
      resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
    };
    const availablePayload: AccountUsageSnapshot = {
      kind: 'available',
      plan: 'pro',
      email: 'owner@example.com',
      rateLimited: false,
      windows: [baseWindow],
    };

    let mode: 'available' | 'throw' | 'unavailable' | 'empty' | 'signed-out' = 'available';
    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          authStatus: async () =>
            mode === 'signed-out'
              ? { kind: 'logged_out', source: 'mock' }
              : { kind: 'logged_in', source: 'mock' },
          accountUsage: async (): Promise<AccountUsageSnapshot> => {
            if (mode === 'signed-out') {
              return { kind: 'unavailable', reason: 'access_token_expired' };
            }
            if (mode === 'throw') throw new Error('network error');
            if (mode === 'unavailable') {
              return { kind: 'unavailable', reason: 'access_token_expired' };
            }
            if (mode === 'empty') {
              return { kind: 'available', rateLimited: false, windows: [] };
            }
            return availablePayload;
          },
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const t1 = clock;
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t1);

    clock += 10_000;
    mode = 'throw';
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t1);

    clock += 10_000;
    mode = 'unavailable';
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t1);

    clock += 10_000;
    mode = 'empty';
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(t1);

    await new Promise((resolve) => setTimeout(resolve, 250));
    clock += 10_000;
    mode = 'signed-out';
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 250));
    clock += 10_000;
    const tRecovery = clock;
    mode = 'available';
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(tRecovery);

    clock += 10_000;
    expect((await mgr.snapshot()).claude?.accounts[0]?.usage?.updatedAt).toBe(tRecovery);
  });

  test('normalizes reordered windows, usedRatio vs usedPercent, -0, whitespace, and defends cache from caller mutation', async () => {
    const home = makeTempDir('cairn-usage-norm-');
    const unavailable = createUnavailableRuntime();
    let clock = 1_700_002_000_000;
    let probeIndex = 0;

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async () => {
            probeIndex += 1;
            if (probeIndex === 1 || probeIndex === 3) {
              return {
                kind: 'available',
                plan: 'pro',
                email: 'owner@example.com',
                rateLimited: false,
                windows: [
                  {
                    id: 'five_hour',
                    label: '5h',
                    durationMs: 18_000_000,
                    scope: { kind: 'account' },
                    usedRatio: 0.25,
                    resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
                  },
                  {
                    id: 'seven_day',
                    label: '7d',
                    usedRatio: 0,
                  },
                ],
              };
            }
            const rawEquivalent: AccountUsageSnapshot = JSON.parse(
              JSON.stringify({
                kind: 'available',
                plan: ' pro ',
                email: ' owner@example.com ',
                rateLimited: false,
                windows: [
                  {
                    id: ' seven_day ',
                    label: '7d',
                    usedPercent: -0,
                    resetsAt: '   ',
                  },
                  {
                    id: ' five_hour ',
                    label: '5h',
                    durationMs: 18_000_000.2,
                    scope: { kind: 'account' },
                    usedPercent: 25,
                    resetsAt: ' 2026-12-12T23:00:00.000Z ',
                  },
                ],
              }),
            );
            return rawEquivalent;
          },
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const t1 = clock;
    const snap1 = await mgr.snapshot();
    expect(snap1.claude?.accounts[0]?.usage?.updatedAt).toBe(t1);
    expect(snap1.claude?.accounts[0]?.usage?.windows.map((w) => w.id)).toEqual([
      'five_hour',
      'seven_day',
    ]);

    clock += 30_000;
    const snap2 = await mgr.snapshot();
    expect(snap2.claude?.accounts[0]?.usage?.updatedAt).toBe(t1);
    expect(JSON.stringify(snap2)).toBe(JSON.stringify(snap1));

    const mutatedWindow = snap1.claude?.accounts[0]?.usage?.windows[0];
    if (mutatedWindow !== undefined) {
      mutatedWindow.usedPercent = 99;
    }

    clock += 30_000;
    const snap3 = await mgr.snapshot();
    expect(snap3.claude?.accounts[0]?.usage?.updatedAt).toBe(t1);
    expect(snap3.claude?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(25);
  });

  test('isolates timestamps across accounts and vendors and resets cache on delete, re-login, and concurrent delete-during-probe', async () => {
    const home = makeTempDir('cairn-usage-iso-');
    const unavailable = createUnavailableRuntime();
    let clock = 1_700_003_000_000;
    let claudeAcct1Ratio = 0.2;
    let claudeGate: ReturnType<typeof deferred<void>> | null = null;
    let claudeProbeStarted: ReturnType<typeof deferred<void>> | null = null;

    const makeWindow = (ratio: number): AccountUsageWindow => ({
      id: 'five_hour',
      label: '5h',
      durationMs: 18_000_000,
      scope: { kind: 'account' },
      usedRatio: ratio,
      resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
    });

    const claudeRuntime = createMockVendorRuntime({
      accountUsage: async (_inst, options) => {
        const dir = options?.env?.CLAUDE_CONFIG_DIR ?? '';
        const isAcct1 = dir.endsWith('/acct_1');
        if (isAcct1 && claudeGate !== null) {
          claudeProbeStarted?.resolve();
          await claudeGate.promise;
        }
        return {
          kind: 'available',
          plan: 'pro',
          email: isAcct1 ? 'a1@example.com' : 'a2@example.com',
          rateLimited: false,
          windows: [makeWindow(isAcct1 ? claudeAcct1Ratio : 0.5)],
        };
      },
      login: async () => ({
        kind: 'logged_in',
        account: { email: 'a1@example.com' },
      }),
    });

    const codexRuntime = createMockVendorRuntime({
      accountUsage: async () => ({
        kind: 'available',
        plan: 'plus',
        email: 'codex@example.com',
        rateLimited: false,
        windows: [makeWindow(0.4)],
      }),
    });

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: claudeRuntime,
        codex: codexRuntime,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Claude 1');
    mgr.ensureAccount('claude', 'acct_2', 'Claude 2');
    mgr.ensureAccount('codex', 'acct_1', 'Codex 1');

    const t1 = clock;
    const snap1 = await mgr.snapshot();
    expect(snap1.claude?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t1);
    expect(snap1.claude?.accounts.find((a) => a.id === 'acct_2')?.usage?.updatedAt).toBe(t1);
    expect(snap1.codex?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t1);

    clock += 30_000;
    const t2 = clock;
    claudeAcct1Ratio = 0.35;
    mgr.setActive('claude', 'acct_2');
    const snap2 = await mgr.snapshot();
    expect(snap2.claude?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t2);
    expect(snap2.claude?.accounts.find((a) => a.id === 'acct_2')?.usage?.updatedAt).toBe(t1);
    expect(snap2.codex?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t1);

    clock += 30_000;
    const t3 = clock;
    await mgr.deleteAccount('claude', 'acct_1');
    mgr.ensureAccount('claude', 'acct_1', 'Claude 1 Recreated');
    const snap3 = await mgr.snapshot();
    expect(snap3.claude?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t3);
    expect(snap3.claude?.accounts.find((a) => a.id === 'acct_2')?.usage?.updatedAt).toBe(t1);

    clock += 30_000;
    const t4 = clock;
    await mgr.startLogin({
      loginId: 'login-reauth-1',
      vendor: 'claude',
      accountId: 'acct_1',
      onEvent: () => {},
    });
    const snap4 = await mgr.snapshot();
    expect(snap4.claude?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t4);

    clock += 30_000;
    const t5 = clock;
    claudeGate = deferred<void>();
    claudeProbeStarted = deferred<void>();
    const meta1 = mgr.listVendorAccounts('claude').find((a) => a.id === 'acct_1')!;
    const inFlightProbe = mgr.probeAccount('claude', meta1);
    await claudeProbeStarted.promise;

    await mgr.deleteAccount('claude', 'acct_1');
    claudeGate.resolve();
    const staleEntry = await inFlightProbe;
    expect(staleEntry.usage?.updatedAt).toBe(t5);

    claudeGate = null;
    claudeProbeStarted = null;
    clock += 30_000;
    const t6 = clock;
    mgr.ensureAccount('claude', 'acct_1', 'Claude 1 Fresh');
    const snap6 = await mgr.snapshot();
    expect(snap6.claude?.accounts.find((a) => a.id === 'acct_1')?.usage?.updatedAt).toBe(t6);
  });

  test('keeps buildOarRunnerPresenceCapabilities accounts payload JSON-identical across consecutive presence snapshots', async () => {
    const home = makeTempDir('cairn-usage-presence-');
    const unavailable = createUnavailableRuntime();
    let clock = 1_700_004_000_000;

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async () => ({
            kind: 'available',
            plan: 'pro',
            email: 'owner@example.com',
            rateLimited: false,
            windows: [
              {
                id: 'five_hour',
                label: '5h',
                durationMs: 18_000_000,
                scope: { kind: 'account' },
                usedRatio: 0.15,
                resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
              },
            ],
          }),
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const sharedPresenceInput = {
      disk: { freeMb: 20_480, floorMb: 2_048, blocked: false, reclaimed: 0 },
      runtimes: {
        runtimes: [],
        skills: [],
      },
      release: {
        version: '1.0.0',
        autoUpdate: () => ({ supported: false, state: 'unsupported' as const }),
      },
      machineTools: [],
      desktop: { ready: true as const },
    };
    const sharedEnv = {
      platform: 'darwin',
      arch: 'arm64',
      host: 'mac-mini.local',
      cpuCores: 8,
      memoryTotalMb: 16_384,
      memoryAvailableMb: 8_192,
      loadAvg1: 0.5,
    };

    const caps1 = buildOarRunnerPresenceCapabilities(
      {
        ...sharedPresenceInput,
        accounts: await mgr.snapshot(),
      },
      sharedEnv,
    );

    clock += 30_000;
    const caps2 = buildOarRunnerPresenceCapabilities(
      {
        ...sharedPresenceInput,
        accounts: await mgr.snapshot(),
      },
      sharedEnv,
    );

    expect(JSON.stringify(caps2.accounts)).toBe(JSON.stringify(caps1.accounts));
  });

  test('overlapping probeAccount() and snapshot() calls resolving out of order never overwrite newer cached usage or states', async () => {
    const home = makeTempDir('cairn-usage-overlap-');
    const unavailable = createUnavailableRuntime();
    const makeWindow = (ratio: number): AccountUsageWindow => ({
      id: 'five_hour',
      label: '5h',
      durationMs: 18_000_000,
      scope: { kind: 'account' },
      usedRatio: ratio,
      resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
    });

    let clock = 1_700_005_000_000;
    let usageCall = 0;
    const probeAGate = deferred<void>();
    const probeAStarted = deferred<void>();
    let listModelsGate: ReturnType<typeof deferred<void>> | null = null;
    let listModelsStarted: ReturnType<typeof deferred<void>> | null = null;
    let unavailCall = 0;
    const unavailGate = deferred<void>();
    const unavailStarted = deferred<void>();
    let snapCall = 0;
    const snap1Gate = deferred<void>();
    const snap1Started = deferred<void>();

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async (_inst, options) => {
            const dir = options?.env?.CLAUDE_CONFIG_DIR ?? '';
            if (dir.endsWith('/acct_usage')) {
              usageCall += 1;
              if (usageCall === 1) {
                probeAStarted.resolve();
                await probeAGate.promise;
                return {
                  kind: 'available',
                  plan: 'pro',
                  email: 'a@example.com',
                  rateLimited: false,
                  windows: [makeWindow(0.2)],
                };
              }
              return {
                kind: 'available',
                plan: 'pro',
                email: 'a@example.com',
                rateLimited: false,
                windows: [makeWindow(0.6)],
              };
            }
            if (dir.endsWith('/acct_models')) {
              if (clock === 1_700_005_100_000) {
                return {
                  kind: 'available',
                  plan: 'pro',
                  email: 'a@example.com',
                  rateLimited: false,
                  windows: [makeWindow(0.2)],
                };
              }
              return {
                kind: 'available',
                plan: 'pro',
                email: 'a@example.com',
                rateLimited: true,
                windows: [makeWindow(1)],
              };
            }
            if (dir.endsWith('/acct_unavail')) {
              unavailCall += 1;
              if (unavailCall === 1) {
                unavailStarted.resolve();
                await unavailGate.promise;
                return { kind: 'unavailable', reason: 'access_token_expired' };
              }
              return {
                kind: 'available',
                plan: 'pro',
                email: 'a@example.com',
                rateLimited: false,
                windows: [makeWindow(0.4)],
              };
            }
            snapCall += 1;
            if (snapCall === 1) {
              snap1Started.resolve();
              await snap1Gate.promise;
              return {
                kind: 'available',
                plan: 'pro',
                email: 'a@example.com',
                rateLimited: false,
                windows: [makeWindow(0.1)],
              };
            }
            return {
              kind: 'available',
              plan: 'pro',
              email: 'a@example.com',
              rateLimited: false,
              windows: [makeWindow(0.8)],
            };
          },
          listModels: async (_inst, options) => {
            const dir = options?.env?.CLAUDE_CONFIG_DIR ?? '';
            if (dir.endsWith('/acct_models') && listModelsGate !== null) {
              listModelsStarted?.resolve();
              await listModelsGate.promise;
            }
            return {
              kind: 'ok',
              models: [{ id: 'claude-sonnet', displayName: 'Claude Sonnet' }],
            };
          },
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    const metaUsage = mgr.ensureAccount('claude', 'acct_usage', 'Usage');
    const metaModels = mgr.ensureAccount('claude', 'acct_models', 'Models');
    const metaUnavail = mgr.ensureAccount('claude', 'acct_unavail', 'Unavail');

    const probeA = mgr.probeAccount('claude', metaUsage);
    await probeAStarted.promise;

    clock = 1_700_005_010_000;
    const resB = await mgr.probeAccount('claude', metaUsage);
    expect(resB.usage?.updatedAt).toBe(1_700_005_010_000);
    expect(resB.usage?.windows[0]?.usedPercent).toBe(60);

    clock = 1_700_005_020_000;
    probeAGate.resolve();
    await probeA;

    clock = 1_700_005_030_000;
    const resC = await mgr.probeAccount('claude', metaUsage);
    expect(resC.usage?.updatedAt).toBe(1_700_005_010_000);
    expect(resC.usage?.windows[0]?.usedPercent).toBe(60);

    clock = 1_700_005_100_000;
    listModelsGate = deferred<void>();
    listModelsStarted = deferred<void>();
    const slowModelsProbe = mgr.probeAccount('claude', metaModels);
    await listModelsStarted.promise;

    clock = 1_700_005_130_000;
    const limitedProbe = await mgr.probeAccount('claude', metaModels);
    expect(limitedProbe.state).toBe('limited');
    expect(limitedProbe.usage?.updatedAt).toBe(1_700_005_130_000);

    listModelsGate.resolve();
    await slowModelsProbe;
    listModelsGate = null;
    listModelsStarted = null;

    clock = 1_700_005_160_000;
    const followLimited = await mgr.probeAccount('claude', metaModels);
    expect(followLimited.state).toBe('limited');
    expect(followLimited.usage?.updatedAt).toBe(1_700_005_130_000);

    clock = 1_700_005_200_000;
    const staleUnavail = mgr.probeAccount('claude', metaUnavail);
    await unavailStarted.promise;

    clock = 1_700_005_210_000;
    const validMid = await mgr.probeAccount('claude', metaUnavail);
    expect(validMid.usage?.updatedAt).toBe(1_700_005_210_000);

    unavailGate.resolve();
    await staleUnavail;

    clock = 1_700_005_220_000;
    const afterStaleUnavail = await mgr.probeAccount('claude', metaUnavail);
    expect(afterStaleUnavail.usage?.updatedAt).toBe(1_700_005_210_000);

    await mgr.deleteAccount('claude', 'acct_usage');
    await mgr.deleteAccount('claude', 'acct_models');
    await mgr.deleteAccount('claude', 'acct_unavail');
    mgr.ensureAccount('claude', 'acct_snap', 'Snap');

    clock = 1_700_009_000_000;
    const snap1 = mgr.snapshot();
    await snap1Started.promise;

    clock = 1_700_009_010_000;
    const snap2 = await mgr.snapshot();
    expect(snap2.claude?.accounts[0]?.usage?.updatedAt).toBe(1_700_009_010_000);

    clock = 1_700_009_020_000;
    snap1Gate.resolve();
    await snap1;

    clock = 1_700_009_030_000;
    const snap3 = await mgr.snapshot();
    expect(snap3.claude?.accounts[0]?.usage?.updatedAt).toBe(1_700_009_010_000);
  });

  test('stale in-flight probes resolving after startLogin() or deleteAccount()+ensureAccount() never mutate persisted metadata or label', async () => {
    const home = makeTempDir('cairn-usage-stale-meta-');
    const unavailable = createUnavailableRuntime();
    const makeWindow = (ratio: number): AccountUsageWindow => ({
      id: 'five_hour',
      label: '5h',
      durationMs: 18_000_000,
      scope: { kind: 'account' },
      usedRatio: ratio,
      resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
    });

    let clock = 1_700_006_000_000;
    let scenario:
      | 'stale-old-signed-in'
      | 'fresh-new'
      | 'omit-meta'
      | 'stale-signed-out'
      | 'stale-deleted' = 'stale-old-signed-in';
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let gateStarted: ReturnType<typeof deferred<void>> | null = null;

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async () => {
            if (
              (scenario === 'stale-old-signed-in' ||
                scenario === 'stale-signed-out' ||
                scenario === 'stale-deleted') &&
              gate !== null
            ) {
              const currentGate = gate;
              const capturedScenario = scenario;
              gateStarted?.resolve();
              await currentGate.promise;
              if (capturedScenario === 'stale-signed-out') {
                return { kind: 'unavailable', reason: 'access_token_expired' };
              }
              return capturedScenario === 'stale-deleted'
                ? {
                    kind: 'available',
                    plan: 'enterprise',
                    email: 'deleted-user@example.com',
                    rateLimited: false,
                    windows: [makeWindow(0.5)],
                  }
                : {
                    kind: 'available',
                    plan: 'pro',
                    email: 'old@example.com',
                    rateLimited: false,
                    windows: [makeWindow(0.2)],
                  };
            }
            if (scenario === 'fresh-new') {
              return {
                kind: 'available',
                plan: 'max',
                email: 'new@example.com',
                rateLimited: false,
                windows: [makeWindow(0.3)],
              };
            }
            return {
              kind: 'available',
              rateLimited: false,
              windows: [makeWindow(0.3)],
            };
          },
          login: async () => ({
            kind: 'logged_in',
            account: { email: 'new@example.com' },
          }),
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    gate = deferred<void>();
    gateStarted = deferred<void>();
    const staleSignedInGate = gate;
    const staleSignedInProbe = mgr.probeAccount('claude', mgr.listVendorAccounts('claude')[0]!);
    await gateStarted.promise;
    gate = null;
    gateStarted = null;

    await mgr.startLogin({
      loginId: 'relogin-stale-1',
      vendor: 'claude',
      accountId: 'acct_1',
      onEvent: () => {},
    });

    clock = 1_700_006_020_000;
    scenario = 'fresh-new';
    const freshSnap = await mgr.snapshot();
    expect(freshSnap.claude?.accounts[0]).toMatchObject({
      identity: 'new@example.com',
      plan: 'max',
      usage: { updatedAt: 1_700_006_020_000 },
    });

    staleSignedInGate.resolve();
    await staleSignedInProbe;

    expect(mgr.listVendorAccounts('claude')[0]).toMatchObject({
      lastIdentity: 'new@example.com',
      lastPlan: 'max',
    });

    clock = 1_700_006_030_000;
    scenario = 'omit-meta';
    const afterStaleSignedIn = await mgr.snapshot();
    expect(afterStaleSignedIn.claude?.accounts[0]).toMatchObject({
      identity: 'new@example.com',
      plan: 'max',
      usage: { updatedAt: 1_700_006_020_000 },
    });

    scenario = 'stale-signed-out';
    gate = deferred<void>();
    gateStarted = deferred<void>();
    const staleSignedOutGate = gate;
    const staleSignedOutProbe = mgr.probeAccount(
      'claude',
      mgr.listVendorAccounts('claude')[0]!,
      undefined,
      { kind: 'logged_out', reason: 'expired' },
    );
    await gateStarted.promise;
    gate = null;
    gateStarted = null;

    await mgr.startLogin({
      loginId: 'relogin-stale-2',
      vendor: 'claude',
      accountId: 'acct_1',
      onEvent: () => {},
    });

    clock = 1_700_006_110_000;
    scenario = 'fresh-new';
    await mgr.snapshot();

    staleSignedOutGate.resolve();
    await staleSignedOutProbe;

    expect(mgr.listVendorAccounts('claude')[0]).toMatchObject({
      lastIdentity: 'new@example.com',
      lastPlan: 'max',
    });

    clock = 1_700_006_120_000;
    scenario = 'omit-meta';
    const afterStaleSignedOut = await mgr.snapshot();
    expect(afterStaleSignedOut.claude?.accounts[0]).toMatchObject({
      identity: 'new@example.com',
      plan: 'max',
      usage: { updatedAt: 1_700_006_110_000 },
    });

    scenario = 'stale-deleted';
    gate = deferred<void>();
    gateStarted = deferred<void>();
    const staleDeletedGate = gate;
    const staleDeletedProbe = mgr.probeAccount('claude', mgr.listVendorAccounts('claude')[0]!);
    await gateStarted.promise;
    gate = null;
    gateStarted = null;

    await mgr.deleteAccount('claude', 'acct_1');
    mgr.ensureAccount('claude', 'acct_1', 'default');

    staleDeletedGate.resolve();
    await staleDeletedProbe;

    const recreatedMeta = mgr.listVendorAccounts('claude')[0];
    expect(recreatedMeta).toMatchObject({ id: 'acct_1', label: 'default' });
    expect(recreatedMeta?.lastIdentity).toBeUndefined();
    expect(recreatedMeta?.lastPlan).toBeUndefined();

    const persistedRaw = readFileSync(join(home, 'accounts', 'state.json'), 'utf8');
    expect(persistedRaw).not.toContain('deleted-user@example.com');
    expect(persistedRaw).not.toContain('enterprise');
  });

  test('patchAccount() preserves lastIdentity and lastPlan while startLogin() re-auth strips stale identity and plan', async () => {
    const home = makeTempDir('cairn-usage-patch-relogin-');
    const unavailable = createUnavailableRuntime();
    let clock = 1_700_004_000_000;
    let includeMeta = true;
    let currentEmail = 'owner1@example.com';
    let currentPlan = 'pro';

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async () => ({
            kind: 'available',
            ...(includeMeta ? { email: currentEmail, plan: currentPlan } : {}),
            rateLimited: false,
            windows: [
              {
                id: 'five_hour',
                label: '5h',
                durationMs: 18_000_000,
                scope: { kind: 'account' },
                usedRatio: 0.25,
                resetsAt: isoInstant('2026-12-12T23:00:00.000Z'),
              },
            ],
          }),
          login: async () => ({
            kind: 'logged_in',
            account: { email: 'brand-new@example.com' },
          }),
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const snap1 = await mgr.snapshot();
    expect(snap1.claude?.accounts[0]).toMatchObject({
      identity: 'owner1@example.com',
      plan: 'pro',
      usage: { updatedAt: 1_700_004_000_000 },
    });

    mgr.patchAccount('claude', 'acct_1', { paused: true });
    mgr.patchAccount('claude', 'acct_1', { label: 'Work Renamed', cooldownUntil: clock + 5_000 });
    mgr.patchAccount('claude', 'acct_1', { paused: false, cooldownUntil: null });
    expect(mgr.listVendorAccounts('claude')[0]).toMatchObject({
      label: 'Work Renamed',
      lastIdentity: 'owner1@example.com',
      lastPlan: 'pro',
    });

    clock += 30_000;
    includeMeta = false;
    const snapAfterPatch = await mgr.snapshot();
    expect(snapAfterPatch.claude?.accounts[0]).toMatchObject({
      identity: 'owner1@example.com',
      plan: 'pro',
      usage: { updatedAt: 1_700_004_000_000 },
    });

    await mgr.startLogin({
      loginId: 'relogin-no-label',
      vendor: 'claude',
      accountId: 'acct_1',
      onEvent: () => {},
    });
    const metaAfterRelogin = mgr.listVendorAccounts('claude')[0];
    expect(metaAfterRelogin?.label).toBe('Work Renamed');
    expect(metaAfterRelogin?.lastIdentity).toBeUndefined();
    expect(metaAfterRelogin?.lastPlan).toBeUndefined();

    clock += 30_000;
    const snapAfterReloginOmit = await mgr.snapshot();
    expect(snapAfterReloginOmit.claude?.accounts[0]?.identity).toBeUndefined();
    expect(snapAfterReloginOmit.claude?.accounts[0]?.plan).toBeUndefined();

    includeMeta = true;
    currentEmail = 'owner2@example.com';
    currentPlan = 'max';
    clock += 30_000;
    await mgr.snapshot();
    expect(mgr.listVendorAccounts('claude')[0]).toMatchObject({
      lastIdentity: 'owner2@example.com',
      lastPlan: 'max',
    });

    await mgr.startLogin({
      loginId: 'relogin-with-label',
      vendor: 'claude',
      accountId: 'acct_1',
      label: 'Reauthed Label',
      onEvent: () => {},
    });
    const metaAfterLabelRelogin = mgr.listVendorAccounts('claude')[0];
    expect(metaAfterLabelRelogin?.label).toBe('Reauthed Label');
    expect(metaAfterLabelRelogin?.lastIdentity).toBeUndefined();
    expect(metaAfterLabelRelogin?.lastPlan).toBeUndefined();
  });

  test('normalizes sub-1 positive durationMs, untrimmed/blank window names, and non-finite clocks into schema-valid usage', async () => {
    const home = makeTempDir('cairn-usage-hardening-');
    const unavailable = createUnavailableRuntime();
    let clock = Number.NaN;
    let call = 0;

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: createMockVendorRuntime({
          accountUsage: async () => {
            call += 1;
            const raw: AccountUsageSnapshot = JSON.parse(
              JSON.stringify({
                kind: 'available',
                rateLimited: false,
                windows:
                  call === 1
                    ? [
                        { name: ' 5h ', durationMs: 0.2, usedPercent: 10 },
                        { name: '   ', label: '   ', usedPercent: 20 },
                      ]
                    : [
                        { name: '', label: '5h', usedPercent: 10 },
                        { name: 'window', usedPercent: 20 },
                      ],
              }),
            );
            return raw;
          },
        }),
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: unavailable,
      },
    });
    mgr.ensureAccount('claude', 'acct_1', 'Work');

    const snap1 = await mgr.snapshot();
    const parsed1 = machineAccountsCapabilitiesSchema.parse(snap1);
    expect(parsed1.claude?.accounts[0]?.usage?.updatedAt).toBe(0);
    expect(parsed1.claude?.accounts[0]?.usage?.windows).toEqual([
      { name: '5h', usedPercent: 10 },
      { name: 'window', usedPercent: 20 },
    ]);

    clock = 1_700_007_000_000;
    const snap2 = await mgr.snapshot();
    const parsed2 = machineAccountsCapabilitiesSchema.parse(snap2);
    expect(parsed2.claude?.accounts[0]?.usage?.updatedAt).toBe(0);
    expect(JSON.stringify(snap2)).toBe(JSON.stringify(snap1));
  });

  test('seeds persisted accounts into cachedSnapshot before slow probes complete', async () => {
    const home = makeTempDir('cairn-persisted-seed-');
    const unavailable = createUnavailableRuntime();
    const gate = deferred<AccountUsageSnapshot>();

    const first = new RunnerAccountsManager({
      home,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: createMockVendorRuntime({
          authStatus: async () => ({ kind: 'logged_in', source: 'mock' }),
          accountUsage: async () => ({
            kind: 'available',
            plan: 'Google AI Pro',
            email: 'owner@example.com',
            rateLimited: false,
            windows: [
              {
                id: 'gemini-weekly',
                label: 'Weekly',
                durationMs: 604_800_000,
                scope: { kind: 'models', name: 'Gemini Models' },
                usedRatio: 0.3,
              },
            ],
          }),
        }),
      },
    });
    first.ensureAccount('antigravity', 'acct_seed', 'owner@example.com');
    await first.snapshot({ manualRefresh: true });

    const restarted = new RunnerAccountsManager({
      home,
      disableHostProbes: true,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: createMockVendorRuntime({
          accountUsage: async () => gate.promise,
        }),
      },
    });

    const pending = restarted.snapshot({ manualRefresh: true });
    const partial = restarted.cachedSnapshot();
    expect(partial.antigravity?.accounts.map((a) => a.id)).toEqual(['acct_seed']);
    expect(partial.antigravity?.accounts[0]?.identity).toBe('owner@example.com');
    expect(partial.antigravity?.accounts[0]?.plan).toBe('Google AI Pro');

    gate.resolve({
      kind: 'available',
      plan: 'Google AI Pro',
      email: 'owner@example.com',
      rateLimited: false,
      windows: [],
    });
    await pending;
  });

  test('retains previous usage when a signed-in probe gets no usage windows, and clears it on sign-out', async () => {
    const home = makeTempDir('cairn-usage-retain-');
    let clock = 1_700_000_000_000;
    let mode: 'ok' | 'missing-usage' | 'signed-out' = 'ok';
    const unavailable = createUnavailableRuntime();

    const mgr = new RunnerAccountsManager({
      home,
      now: () => clock,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        devin: unavailable,
        opencode: unavailable,
        antigravity: createMockVendorRuntime({
          authStatus: async () =>
            mode === 'signed-out'
              ? { kind: 'logged_out', source: 'mock' }
              : { kind: 'logged_in', source: 'mock' },
          accountUsage: async (): Promise<AccountUsageSnapshot> =>
            mode === 'ok'
              ? {
                  kind: 'available',
                  plan: 'Google AI Pro',
                  email: 'owner@example.com',
                  rateLimited: false,
                  windows: [
                    {
                      id: 'gemini-weekly',
                      label: 'Weekly',
                      durationMs: 604_800_000,
                      scope: { kind: 'models', name: 'Gemini Models' },
                      usedRatio: 0.4,
                      resetsAt: isoInstant('2026-12-27T12:00:00.000Z'),
                    },
                  ],
                }
              : { kind: 'unavailable', reason: 'access_token_expired' },
        }),
      },
    });
    mgr.ensureAccount('antigravity', 'acct_1', 'owner@example.com');

    const snap1 = await mgr.snapshot({ manualRefresh: true });
    expect(snap1.antigravity?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(snap1.antigravity?.accounts[0]?.usage?.updatedAt).toBe(1_700_000_000_000);

    clock += 60_000;
    mode = 'missing-usage';
    const snap2 = await mgr.snapshot({ manualRefresh: true });
    expect(snap2.antigravity?.accounts[0]?.state).toBe('signed-in');
    expect(snap2.antigravity?.accounts[0]?.usage?.windows).toHaveLength(1);
    expect(snap2.antigravity?.accounts[0]?.usage?.updatedAt).toBe(1_700_000_000_000);

    await new Promise((resolve) => setTimeout(resolve, 250));
    clock += 60_000;
    mode = 'signed-out';
    const snap3 = await mgr.snapshot();
    expect(snap3.antigravity?.accounts[0]?.state).toBe('signed-out');
    expect(snap3.antigravity?.accounts[0]?.usage).toBeUndefined();
  });
});
