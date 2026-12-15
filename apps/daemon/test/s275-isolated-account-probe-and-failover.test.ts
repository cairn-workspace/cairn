import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'cairn-s275-'));
  tempDirs.push(dir);
  return dir;
}

const DEVIN_INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/devin',
  version: '2.1.0',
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

describe('s275: isolated multi-account probe & automatic failover', () => {
  test('(3a) broken static-devin (0 models under isolated env) is marked signed-out and auto-fails over to healthy Teams account', async () => {
    const home = makeTempHome();
    const seenEnvs: Array<Readonly<Record<string, string | null>> | undefined> = [];

    const devinRuntimeStub: RunnerAccountRuntime = makeRuntime({
      installation: async () => DEVIN_INSTALL,
      authStatus: async (_inst, opts) => {
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_healthy')) {
          return {
            kind: 'logged_in',
            source: 'cli',
            account: { email: 'team@example.com', plan: 'teams' },
          };
        }
        if (xdg.includes('acct_broken')) {
          return {
            kind: 'logged_in',
            source: 'cli',
            account: { email: 'broken@example.com', plan: 'free' },
          };
        }
        return { kind: 'logged_out', source: 'cli' };
      },
      listModels: async (_inst, opts) => {
        seenEnvs.push(opts?.env);
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_healthy')) {
          return {
            kind: 'ok',
            models: [
              { id: 'swe-2.5', displayName: 'Devin SWE 2.5' },
              { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
            ],
          };
        }
        return { kind: 'ok', models: [] };
      },
    });

    const mgr = new RunnerAccountsManager({
      home,
      runtimes: { devin: devinRuntimeStub },
    });

    mgr.ensureAccount('devin', 'acct_broken', 'Devin Broken');
    mgr.setActive('devin', 'acct_broken');
    mgr.ensureAccount('devin', 'acct_healthy', 'Devin Teams');
    expect(mgr.activeAccountId('devin')).toBe('acct_broken');

    const snap = await mgr.snapshot();
    const devinSnap = snap.devin!;
    const brokenEntry = devinSnap.accounts.find((a) => a.id === 'acct_broken');
    const healthyEntry = devinSnap.accounts.find((a) => a.id === 'acct_healthy');

    expect(brokenEntry?.state).toBe('signed-out');
    expect(healthyEntry?.state).toBe('signed-in');
    expect(devinSnap.activeAccountId).toBe('acct_healthy');
    expect(mgr.activeAccountId('devin')).toBe('acct_healthy');
    expect(mgr.resolveLaunchEnv('devin')?.accountId).toBe('acct_healthy');
    expect(seenEnvs.some((e) => e?.XDG_DATA_HOME?.includes('acct_broken'))).toBe(true);
    expect(seenEnvs.some((e) => e?.XDG_DATA_HOME?.includes('acct_healthy'))).toBe(true);
  });

  test('(3b) presence capabilities probes Devin under isolated active account env instead of leaking unisolated host env', async () => {
    const observedListModelsEnvs: Array<Readonly<Record<string, string | null>> | undefined> = [];
    const devinStub: SessionlessRuntime = makeRuntime({
      installation: async () => DEVIN_INSTALL,
      listModels: async (_inst, opts) => {
        observedListModelsEnvs.push(opts?.env);
        const xdg = opts?.env?.XDG_DATA_HOME ?? '';
        if (xdg.includes('acct_healthy')) {
          return {
            kind: 'ok',
            models: [{ id: 'swe-2.5', displayName: 'Devin SWE 2.5' }],
          };
        }
        if (xdg.includes('static-devin')) {
          return { kind: 'ok', models: [] };
        }
        return {
          kind: 'ok',
          models: Array.from({ length: 185 }, (_, i) => ({
            id: `host-leaked-${i}`,
            displayName: `Host Leaked ${i}`,
          })),
        };
      },
    });

    let activeDir = '/tmp/accounts/devin/static-devin/data';
    const collector = createOarPresenceCapabilitiesCollector({
      devin: devinStub,
      antigravity: makeRuntime(),
      codex: makeRuntime(),
      envForRuntime: (rt) => (rt === 'devin' ? { XDG_DATA_HOME: activeDir } : undefined),
    });

    const first = await collector.refresh();
    expect(first.devin?.models).toEqual([]);
    expect(observedListModelsEnvs[0]?.XDG_DATA_HOME).toBe(activeDir);

    activeDir = '/tmp/accounts/devin/acct_healthy/data';
    const second = await collector.refresh();
    expect(second.devin?.models).toEqual([{ id: 'swe-2.5', name: 'Devin SWE 2.5' }]);
  });
});
