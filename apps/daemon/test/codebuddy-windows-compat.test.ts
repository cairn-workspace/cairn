import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  resolveManagedHarnessBinaryPath,
  verifyHarnessBinary,
} from '../src/backend/harness-reconcile.js';
import { realDoctorEnv } from '../src/doctor.js';
import { createRuntimeEnvResolver } from '../src/oar-runtime-env.js';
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
      process.env.CodeBuddy_Api_Key = 'sk-host-should-be-stripped';
      delete process.env.CODEBUDDY_API_KEY;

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
      expect(seenInstallTimeouts.some((ms) => ms === 20_000)).toBe(true);
      expect(seenAuthTimeouts[0]).toBe(20_000);
      expect(seenModelTimeouts[0]).toBe(20_000);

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

  test('resolveManagedHarnessBinaryPath handles win32 shims and executables cleanly', () => {
    const winHome = 'C:\\Users\\Alice\\.cairn';
    const expectedCmd = win32.join(
      winHome,
      'runtimes',
      'codebuddy',
      'current',
      'bin',
      'codebuddy.cmd',
    );
    const expectedExe = win32.join(
      winHome,
      'runtimes',
      'codebuddy',
      'current',
      'bin',
      'codebuddy.exe',
    );

    const cmdOnly = resolveManagedHarnessBinaryPath(winHome, 'codebuddy', {
      platform: 'win32',
      exists: (path) => path === expectedCmd,
    });
    expect(cmdOnly).toBe(expectedCmd);

    const exeAndCmd = resolveManagedHarnessBinaryPath(winHome, 'codebuddy', {
      platform: 'win32',
      exists: (path) => path === expectedCmd || path === expectedExe,
    });
    expect(exeAndCmd).toBe(expectedExe);

    const posixHome = '/home/alice/.cairn';
    const posixPath = '/home/alice/.cairn/runtimes/codebuddy/current/bin/codebuddy';
    expect(
      resolveManagedHarnessBinaryPath(posixHome, 'codebuddy', {
        platform: 'linux',
        exists: (path) => path === posixPath,
      }),
    ).toBe(posixPath);
  });

  test('verifyHarnessBinary wraps .cmd shims via cmd.exe on win32 and launches .exe directly', async () => {
    const dir = createTempDir();
    mkdirSync(dir, { recursive: true });
    const cmdBin = join(dir, 'codebuddy.cmd');
    const exeBin = join(dir, 'codebuddy.exe');
    writeFileSync(cmdBin, '@echo 2.190.0\r\n');
    writeFileSync(exeBin, 'stub-exe');
    expect(existsSync(cmdBin)).toBe(true);

    const cmdCalls: Array<{
      file: string;
      args: readonly string[];
      timeout: number;
      windowsHide?: boolean;
      windowsVerbatimArguments?: boolean;
    }> = [];

    const cmdResult = await verifyHarnessBinary(cmdBin, {
      platform: 'win32',
      expectedVersion: '2.190.0',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      execProbe: async (file, args, options) => {
        cmdCalls.push({
          file,
          args,
          timeout: options.timeout,
          ...(options.windowsHide !== undefined ? { windowsHide: options.windowsHide } : {}),
          ...(options.windowsVerbatimArguments !== undefined
            ? { windowsVerbatimArguments: options.windowsVerbatimArguments }
            : {}),
        });
        return { stdout: 'codebuddy 2.190.0\n', stderr: '' };
      },
    });

    expect(cmdResult.ok).toBe(true);
    expect(cmdResult.verifiedVersion).toBe('2.190.0');
    expect(cmdCalls).toHaveLength(1);
    expect(cmdCalls[0]?.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(cmdCalls[0]?.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(cmdCalls[0]?.args[3]).toContain('--version');
    expect(cmdCalls[0]?.windowsVerbatimArguments).toBe(true);
    expect(cmdCalls[0]?.windowsHide).toBe(true);
    expect(cmdCalls[0]?.timeout).toBe(20_000);

    const exeCalls: Array<{ file: string; args: readonly string[]; verbatim?: boolean }> = [];
    const exeResult = await verifyHarnessBinary(exeBin, {
      platform: 'win32',
      execProbe: async (file, args, options) => {
        exeCalls.push({
          file,
          args,
          ...(options.windowsVerbatimArguments !== undefined
            ? { verbatim: options.windowsVerbatimArguments }
            : {}),
        });
        return { stdout: '2.190.0\n', stderr: '' };
      },
    });
    expect(exeResult.ok).toBe(true);
    expect(exeCalls[0]?.file).toBe(exeBin);
    expect(exeCalls[0]?.args).toEqual(['--version']);
    expect(exeCalls[0]?.verbatim).toBeUndefined();
  });

  test('realDoctorEnv resolves commands with where.exe on win32 instead of sh', () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const docEnv = realDoctorEnv({
      platform: 'win32',
      run: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: args[0] === 'codebuddy' ? 0 : 1, stdout: '' };
      },
    });

    expect(docEnv.which('codebuddy')).toBe(true);
    expect(docEnv.which('missing-cli')).toBe(false);
    expect(calls).toEqual([
      { cmd: 'where.exe', args: ['codebuddy'] },
      { cmd: 'where.exe', args: ['missing-cli'] },
    ]);
  });
});
