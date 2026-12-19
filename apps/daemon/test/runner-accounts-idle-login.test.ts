import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation } from '@botiverse/oar';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VENDORS = ['claude', 'codex', 'devin', 'opencode', 'antigravity', 'codebuddy'] as const;
type Vendor = (typeof VENDORS)[number];

const INSTALL: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/cli',
  version: '1.0.0',
};

function runtimeWith(listModels: SessionlessRuntime['listModels']): RunnerAccountRuntime {
  return {
    installation: async () => INSTALL,
    sessionCapabilities: () => ({ steer: false, taskEventTypes: [] }),
    refusedSessionOptions: {},
    manualCompaction: { kind: 'unsupported', reason: 'not supported' },
    authStatus: async () => ({ kind: 'logged_in', source: 'cli', account: { email: 'a@b.c' } }),
    listModels,
  };
}

async function stateAfterListModelsFailure(vendor: Vendor, failure: Error): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'cairn-idle-login-'));
  tempDirs.push(home);
  const idle = runtimeWith(async () => {
    throw failure;
  });
  const runtimes = Object.fromEntries(
    VENDORS.map((v) => [
      v,
      v === vendor ? idle : runtimeWith(async () => ({ kind: 'ok', models: [] })),
    ]),
  ) as Record<Vendor, RunnerAccountRuntime>;
  const mgr = new RunnerAccountsManager({ home, runtimes, probeTimeoutMs: 200 });
  mgr.ensureAccount(vendor, 'acct_idle', 'Idle');
  mgr.setActive(vendor, 'acct_idle');
  const snap = await mgr.snapshot();
  return snap[vendor]!.accounts.find((a) => a.id === 'acct_idle')!.state;
}

describe('an idle login that is still valid never reads as signed out', () => {
  for (const vendor of VENDORS) {
    test(`${vendor}: a model listing that fails for a non-auth reason keeps the login signed in`, async () => {
      const failure = new Error('Failed to list models', {
        cause: new Error('connect ETIMEDOUT while the machine was asleep'),
      });
      expect(await stateAfterListModelsFailure(vendor, failure)).toBe('signed-in');
    });

    test(`${vendor}: a model listing the vendor rejects as unauthorized still reads signed out`, async () => {
      const failure = new Error('Failed to list models', {
        cause: new Error('GET /models failed: 401 Unauthorized'),
      });
      expect(await stateAfterListModelsFailure(vendor, failure)).toBe('signed-out');
    });
  }
});
