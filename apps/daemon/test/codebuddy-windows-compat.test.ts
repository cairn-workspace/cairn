import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultRuntimeProbeTimeoutMs } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-cb-win-daemon-'));
  tempDirs.push(dir);
  return dir;
}

function unavailableRuntime(id: RunnerAccountVendor): RunnerAccountRuntime {
  return {
    id,
    installation: async () => ({ kind: 'not_found' }),
  };
}

function buildMockRuntimes(
  codebuddy: RunnerAccountRuntime,
): Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>> {
  const map: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>> = {};
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    map[vendor] = unavailableRuntime(vendor);
  }
  map.codebuddy = codebuddy;
  return map;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('CodeBuddy Windows compatibility in @xiechimon/cairn-cli', () => {
  test('RunnerAccountsManager strips mixed-case CodeBuddy_Api_Key, forwards win32 timeoutMs, and flags unauthenticated listModels', async () => {
    const home = createTempDir();
    const seenInstallTimeouts: Array<number | undefined> = [];
    const seenAuthTimeouts: Array<number | undefined> = [];
    const seenModelTimeouts: Array<number | undefined> = [];

    const makeCodebuddyMock = (listModelsMode: 'ok' | 'unauthenticated'): RunnerAccountRuntime => ({
      id: 'codebuddy',
      installation: async (opts) => {
        seenInstallTimeouts.push(opts?.timeoutMs);
        return {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        };
      },
      authStatus: async (_inst, opts) => {
        seenAuthTimeouts.push(opts?.timeoutMs);
        return {
          kind: 'logged_in',
          source: 'cli',
          account: { email: 'win-user@example.com' },
        };
      },
      listModels: async (_inst, opts) => {
        seenModelTimeouts.push(opts?.timeoutMs);
        if (listModelsMode === 'unauthenticated') {
          return { kind: 'unauthenticated', detail: 'sign in required' };
        }
        return {
          kind: 'ok',
          models: [{ id: 'hy4flash-free', displayName: 'Hy4 Flash' }],
        };
      },
    });

    const prevKey = process.env.CodeBuddy_Api_Key;
    const prevUpper = process.env.CODEBUDDY_API_KEY;
    try {
      delete process.env.CODEBUDDY_API_KEY;
      process.env.CodeBuddy_Api_Key = 'sk-host-should-be-stripped';

      const mgr = new RunnerAccountsManager({
        home,
        platform: 'win32',
        runtimes: buildMockRuntimes(makeCodebuddyMock('ok')),
      });
      mgr.ensureAccount('codebuddy', 'win-acct', 'Windows CodeBuddy');

      const probeEnv = mgr.resolveProbeEnv('codebuddy');
      expect(probeEnv).toBeDefined();
      expect(probeEnv?.CODEBUDDY_API_KEY).toBe('');
      expect(probeEnv?.CodeBuddy_Api_Key).toBeUndefined();
      expect(probeEnv?.CODEBUDDY_CONFIG_DIR).toBe(join(home, 'accounts', 'codebuddy', 'win-acct'));

      const snapOk = await mgr.snapshot();
      const cbOk = snapOk.codebuddy?.accounts.find((a) => a.id === 'win-acct');
      expect(cbOk?.state).toBe('signed-in');
      const winTimeout = defaultRuntimeProbeTimeoutMs('win32');
      expect(seenInstallTimeouts.some((ms) => ms === winTimeout)).toBe(true);
      expect(seenAuthTimeouts[0]).toBe(winTimeout);
      expect(seenModelTimeouts[0]).toBe(winTimeout);

      const mgrUnauth = new RunnerAccountsManager({
        home,
        platform: 'win32',
        runtimes: buildMockRuntimes(makeCodebuddyMock('unauthenticated')),
      });
      const snapUnauth = await mgrUnauth.snapshot();
      const cbUnauth = snapUnauth.codebuddy?.accounts.find((a) => a.id === 'win-acct');
      expect(cbUnauth?.state).toBe('signed-out');

      delete process.env.CodeBuddy_Api_Key;
      const cleanProbeEnv = mgr.resolveProbeEnv('codebuddy');
      expect(cleanProbeEnv).toBeDefined();
      expect('CODEBUDDY_API_KEY' in (cleanProbeEnv ?? {})).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env.CodeBuddy_Api_Key;
      else process.env.CodeBuddy_Api_Key = prevKey;
      if (prevUpper === undefined) delete process.env.CODEBUDDY_API_KEY;
      else process.env.CODEBUDDY_API_KEY = prevUpper;
    }
  });

  test('createRuntimeEnvResolver respects mixed-case CodeBuddy_Api_Key grants on win32', async () => {
    const home = createTempDir();
    const resolveEnv = createRuntimeEnvResolver({
      home,
      platform: 'win32',
      fetchCredential: async () => ({ env: {} }),
    });

    const explicitEnv = await resolveEnv({
      runtime: 'codebuddy',
      accountId: undefined,
      sessionId: 'sess-win-explicit',
      runEpoch: 1,
      dispatchedEnv: { CodeBuddy_Api_Key: 'granted-secret' },
    });
    expect(explicitEnv.CODEBUDDY_API_KEY).toBeUndefined();

    const defaultEnv = await resolveEnv({
      runtime: 'codebuddy',
      accountId: undefined,
      sessionId: 'sess-win-default',
      runEpoch: 1,
    });
    expect(defaultEnv.CODEBUDDY_API_KEY).toBe('');
  });
});
