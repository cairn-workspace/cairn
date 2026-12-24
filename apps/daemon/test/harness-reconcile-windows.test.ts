import { existsSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { defaultRuntimeProbeTimeoutMs } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import {
  resolveManagedHarnessBinaryPath,
  verifyHarnessBinary,
} from '../src/backend/harness-reconcile.js';
import { testTempDir } from './test-temp-dir.js';

describe('CodeBuddy binary discovery and version probes on Windows', () => {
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
    const posixPath = join(posixHome, 'runtimes', 'codebuddy', 'current', 'bin', 'codebuddy');
    expect(
      resolveManagedHarnessBinaryPath(posixHome, 'codebuddy', {
        platform: 'linux',
        exists: (path) => path === posixPath,
      }),
    ).toBe(posixPath);
  });

  test('verifyHarnessBinary wraps .cmd shims via cmd.exe on win32 and launches .exe directly', async () => {
    const dir = testTempDir('cairn-harness-win-');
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
    expect(cmdCalls[0]?.timeout).toBe(defaultRuntimeProbeTimeoutMs('win32'));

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
});
