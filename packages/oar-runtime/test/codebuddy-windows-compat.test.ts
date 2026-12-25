import {
  applyLoginShellEnv,
  hasEnvKey,
  readEnvValue,
  SHELL_ENV_RESOLVED_VAR,
} from '@cairn/shared/shell-env';
import { describe, expect, test } from 'vitest';
import {
  buildHostToolsBridgeMcpServer,
  defaultRuntimeProbeTimeoutMs,
  ensureStandardCliPathsInEnv,
  hostToolsFallbackSocketPath,
  installManagedRuntime,
  type ManagedRuntimeLike,
  probeManagedRuntime,
  resolveCredentialStorePath,
  resolveOarHarnessRuntime,
  runtimeDefaultHomeDir,
} from '../src/index.js';
import { isWindowsNamedPipePath, resolveHostToolsSocketLocation } from '../src/mcp.js';

describe('CodeBuddy Windows compatibility in @cairn/oar-runtime', () => {
  test('ensureStandardCliPathsInEnv handles mixed-case Path, semicolon delimiter, and Windows CLI directories', () => {
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32;c:\\Users\\Alice\\scoop\\shims;C:\\Custom\\Bin',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      PNPM_HOME: 'D:\\pnpm-home',
      VOLTA_HOME: 'D:\\Volta',
      ProgramFiles: 'C:\\Program Files',
      USERPROFILE: 'C:\\Users\\Alice',
    };

    const next = ensureStandardCliPathsInEnv(env, { platform: 'win32' });
    expect(next).toBe(env.PATH);
    expect('Path' in env).toBe(false);
    const entries = next.split(';');
    expect(entries).toContain('C:\\Users\\Alice\\AppData\\Roaming\\npm');
    expect(entries).toContain('D:\\pnpm-home');
    expect(entries).toContain('C:\\Users\\Alice\\AppData\\Local\\pnpm');
    expect(entries).toContain('D:\\Volta\\bin');
    expect(entries).toContain('C:\\Users\\Alice\\.local\\bin');
    expect(entries).toContain('C:\\Users\\Alice\\.bun\\bin');
    expect(entries).toContain('C:\\Program Files\\nodejs');
    const scoopMatches = entries.filter(
      (entry) => entry.toLowerCase() === 'c:\\users\\alice\\scoop\\shims',
    );
    expect(scoopMatches).toHaveLength(1);
  });

  test('applyLoginShellEnv cleans stale overlay dirs using semicolon and case-insensitive Path on Windows', async () => {
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Local\\Temp\\cairn-overlay-xyz;C:\\Users\\Alice\\AppData\\Roaming\\npm',
      [SHELL_ENV_RESOLVED_VAR]: '1',
    };

    await applyLoginShellEnv({ env, platform: 'win32' });
    expect('Path' in env).toBe(false);
    expect(env.PATH).toBe('C:\\Program Files\\nodejs;C:\\Users\\Alice\\AppData\\Roaming\\npm');
  });

  test('defaultRuntimeProbeTimeoutMs stays at or above 20s across platforms', () => {
    expect(defaultRuntimeProbeTimeoutMs('win32')).toBeGreaterThanOrEqual(20_000);
    expect(defaultRuntimeProbeTimeoutMs('linux')).toBeGreaterThanOrEqual(20_000);
    expect(defaultRuntimeProbeTimeoutMs('darwin')).toBeGreaterThanOrEqual(20_000);
  });

  test('readEnvValue and hasEnvKey perform case-insensitive lookups only on win32', () => {
    const env = { CodeBuddy_Config_Dir: 'C:\\Users\\Alice\\.codebuddy-work' };
    expect(readEnvValue(env, 'CODEBUDDY_CONFIG_DIR', 'win32')).toBe(
      'C:\\Users\\Alice\\.codebuddy-work',
    );
    expect(hasEnvKey(env, 'CODEBUDDY_CONFIG_DIR', 'win32')).toBe(true);
    expect(readEnvValue(env, 'CODEBUDDY_CONFIG_DIR', 'linux')).toBeUndefined();
    expect(hasEnvKey(env, 'CODEBUDDY_CONFIG_DIR', 'linux')).toBe(false);
  });

  test('probeManagedRuntime forwards win32 timeoutMs and isolates CodeBuddy single-flight cache by CODEBUDDY_CONFIG_DIR', async () => {
    const seenTimeouts: number[] = [];
    const authCalls: Array<{ dir?: string; timeoutMs?: number }> = [];
    const modelCalls: Array<{ dir?: string; timeoutMs?: number }> = [];

    const mockCodebuddy: ManagedRuntimeLike = {
      id: 'codebuddy',
      installation: async (opts) => {
        if (opts?.timeoutMs !== undefined) seenTimeouts.push(opts.timeoutMs);
        return {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        };
      },
      authStatus: async (_inst, opts) => {
        const dir = readEnvValue(opts?.env ?? {}, 'CODEBUDDY_CONFIG_DIR', 'win32');
        if (opts?.timeoutMs !== undefined) {
          authCalls.push({ ...(dir !== undefined ? { dir } : {}), timeoutMs: opts.timeoutMs });
        }
        return {
          kind: 'logged_in',
          source: 'cli',
          account: {
            email: dir?.includes('acct-a') ? 'alice-a@example.com' : 'alice-b@example.com',
          },
        };
      },
      listModels: async (_inst, opts) => {
        const dir = readEnvValue(opts?.env ?? {}, 'CODEBUDDY_CONFIG_DIR', 'win32');
        if (opts?.timeoutMs !== undefined) {
          modelCalls.push({ ...(dir !== undefined ? { dir } : {}), timeoutMs: opts.timeoutMs });
        }
        return {
          kind: 'ok',
          models: [
            {
              id: dir?.includes('acct-a') ? 'hy4flash-free' : 'hy4std',
              displayName: dir?.includes('acct-a') ? 'Hy4 Flash' : 'Hy4 Std',
            },
          ],
        };
      },
    };

    const [entryA, entryB] = await Promise.all([
      probeManagedRuntime('codebuddy', {
        platform: 'win32',
        includeModels: true,
        env: { Path: 'C:\\Windows\\System32' },
        envForRuntime: () => ({ CodeBuddy_Config_Dir: 'C:\\cairn\\accounts\\codebuddy\\acct-a' }),
        runtimes: { codebuddy: mockCodebuddy },
      }),
      probeManagedRuntime('codebuddy', {
        platform: 'win32',
        includeModels: true,
        env: { Path: 'C:\\Windows\\System32' },
        envForRuntime: () => ({ CodeBuddy_Config_Dir: 'C:\\cairn\\accounts\\codebuddy\\acct-b' }),
        runtimes: { codebuddy: mockCodebuddy },
      }),
    ]);

    expect(seenTimeouts.every((ms) => ms === defaultRuntimeProbeTimeoutMs('win32'))).toBe(true);
    expect(entryA.installState).toBe('available');
    expect(entryA.authState).toBe('logged_in');
    expect(entryA.accountLabel).toBe('alice-a@example.com');
    expect(entryA.models?.map((m) => m.id)).toEqual(['hy4flash-free']);

    expect(entryB.accountLabel).toBe('alice-b@example.com');
    expect(entryB.models?.map((m) => m.id)).toEqual(['hy4std']);

    expect(authCalls).toHaveLength(2);
    expect(modelCalls).toHaveLength(2);
    expect(authCalls.every((c) => c.timeoutMs === defaultRuntimeProbeTimeoutMs('win32'))).toBe(
      true,
    );
    expect(modelCalls.every((c) => c.timeoutMs === defaultRuntimeProbeTimeoutMs('win32'))).toBe(
      true,
    );
  });

  test('installManagedRuntime skips macOS quarantine clearing on Windows and forwards timeoutMs', async () => {
    const installTimeouts: Array<number | undefined> = [];
    let xattrCalled = 0;

    const mockCodebuddy: ManagedRuntimeLike = {
      id: 'codebuddy',
      installation: async (opts) => {
        installTimeouts.push(opts?.timeoutMs);
        return {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        };
      },
      install: async () => ({
        kind: 'installed',
        installation: {
          kind: 'available',
          via: 'executable',
          command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codebuddy.cmd',
          version: '2.190.0',
        },
        output: 'installed',
      }),
    };

    const outcome = await installManagedRuntime('codebuddy', {
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32' },
      runtimes: { codebuddy: mockCodebuddy },
      runXattr: () => {
        xattrCalled += 1;
      },
    });

    expect(outcome.ok).toBe(true);
    expect(xattrCalled).toBe(0);
    expect(installTimeouts.every((ms) => ms === defaultRuntimeProbeTimeoutMs('win32'))).toBe(true);
  });

  test('host-tools bridge uses Windows named pipes and accepts them in MCP server specs', () => {
    const fallback = hostToolsFallbackSocketPath('C:\\Users\\Alice\\repo', 'sess-win', 'win32');
    expect(fallback).toMatch(/^\\\\\.\\pipe\\cairn-mcp-[0-9a-f]{16}$/);

    const resolved = resolveHostToolsSocketLocation(
      'C:\\Users\\Alice\\.cairn\\sockets',
      'sess-win',
      'win32',
    );
    expect(resolved.socketDir).toBeUndefined();
    expect(isWindowsNamedPipePath(resolved.socketPath)).toBe(true);
    expect(isWindowsNamedPipePath('\\\\?\\pipe\\cairn-mcp-test')).toBe(true);
    expect(isWindowsNamedPipePath('/tmp/cairn.sock')).toBe(false);
    expect(isWindowsNamedPipePath('\\\\.\\pipe\\')).toBe(false);
    expect(isWindowsNamedPipePath('\\\\.\\pipe\\bad/name')).toBe(false);

    const mcp = buildHostToolsBridgeMcpServer({
      runnerCommand: 'C:\\Program Files\\nodejs\\node.exe',
      runnerArgs: ['C:\\cairn\\cli.mjs', 'mcp-bridge'],
      socketPath: resolved.socketPath,
    });
    expect('command' in mcp).toBe(true);
    if ('command' in mcp) {
      expect(mcp.command).toBe('C:\\Program Files\\nodejs\\node.exe');
      expect(mcp.args).toEqual([
        'C:\\cairn\\cli.mjs',
        'mcp-bridge',
        '--socket',
        resolved.socketPath,
      ]);
    }
  });

  test('resolveCredentialStorePath and runtimeDefaultHomeDir resolve CodeBuddy Windows stores case-insensitively', () => {
    const cbRuntime = resolveOarHarnessRuntime('codebuddy');
    const overrideDefault = runtimeDefaultHomeDir(
      cbRuntime,
      { CodeBuddy_Config_Dir: 'D:\\cb-work' },
      'C:\\Users\\Alice',
      'win32',
    );
    expect(overrideDefault).toBe('D:\\cb-work');

    const fallbackDefault = runtimeDefaultHomeDir(cbRuntime, {}, 'C:\\Users\\Alice', 'win32');
    expect(fallbackDefault).toBe('C:\\Users\\Alice\\.codebuddy');

    const firstStore = cbRuntime.credentials?.stores?.[0];
    if (firstStore !== undefined) {
      const resolvedStore = resolveCredentialStorePath(
        firstStore,
        { CodeBuddy_Config_Dir: 'D:\\cb-work' },
        'C:\\Users\\Alice',
        'win32',
      );
      expect(resolvedStore).not.toBeNull();
      expect(resolvedStore).toContain('D:\\cb-work');
    }
  });
});
