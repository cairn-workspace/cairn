import type { InstallationSnapshot, InstallOptions, InstallResult } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { standardCliBinDirs } from '../src/harnesses/acp/platform.js';
import {
  collectMacOsQuarantineTargets,
  installManagedRuntime,
  type ManagedRuntimeLike,
} from '../src/harnesses/managed-install.js';

describe('managed install diagnostics, opencode line default, and bin discovery (#9473)', () => {
  test('standardCliBinDirs includes .opencode/bin on macOS, Linux, and Windows', () => {
    expect(standardCliBinDirs('darwin', {}, '/Users/demo')).toContain('/Users/demo/.opencode/bin');
    expect(standardCliBinDirs('linux', {}, '/home/demo')).toContain('/home/demo/.opencode/bin');
    expect(
      standardCliBinDirs(
        'win32',
        { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
        'C:\\Users\\demo',
      ),
    ).toContain('C:\\Users\\demo\\.opencode\\bin');
  });

  test('collectMacOsQuarantineTargets finds opencode under ~/.opencode/bin', () => {
    const target = '/Users/demo/.opencode/bin/opencode';
    const found = collectMacOsQuarantineTargets('opencode', {
      env: { PATH: '/usr/bin' },
      homeDir: '/Users/demo',
      exists: (p) => p === target,
      realpath: (p) => p,
    });
    expect(found).toContain(target);
  });

  test('defaults to latest declared installLine when runtime declares installLines and merges opts.line with installOptions', async () => {
    const seenOpts: Array<InstallOptions | undefined> = [];
    let installed = false;
    const opencodeStub: ManagedRuntimeLike = {
      id: 'opencode',
      installLines: [
        { line: 'v1', description: 'OpenCode 1' },
        { line: 'v2', description: 'OpenCode 2' },
      ],
      installation: async (): Promise<InstallationSnapshot> =>
        installed
          ? {
              kind: 'available',
              via: 'executable',
              command: '/Users/demo/.opencode/bin/opencode',
              version: 'opencode v2.2.7',
            }
          : { kind: 'not_found' },
      install: async (options?: InstallOptions): Promise<InstallResult> => {
        seenOpts.push(options);
        if (options?.line === undefined) {
          return {
            kind: 'unsupported',
            reason: 'line_required',
            detail: 'choose a release line: v1, v2',
          };
        }
        installed = true;
        return {
          kind: 'installed',
          line: options.line,
          installation: {
            kind: 'available',
            via: 'executable',
            command: '/Users/demo/.opencode/bin/opencode',
            version: 'opencode v2.2.7',
          },
          output: 'installed ok',
        };
      },
    };

    const progressEvents: unknown[] = [];
    const outcome = await installManagedRuntime('opencode', {
      runtimes: { opencode: opencodeStub },
      installOptions: { onProgress: (p) => progressEvents.push(p) },
      platform: 'linux',
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.action).toBe('installed');
    expect(seenOpts).toHaveLength(1);
    expect(seenOpts[0]?.line).toBe('v2');
    expect(typeof seenOpts[0]?.onProgress).toBe('function');

    installed = false;
    seenOpts.length = 0;
    const explicitOutcome = await installManagedRuntime('opencode', {
      runtimes: { opencode: opencodeStub },
      line: 'v1',
      installOptions: { onProgress: (p) => progressEvents.push(p) },
      platform: 'linux',
    });
    expect(explicitOutcome.ok).toBe(true);
    expect(seenOpts[0]?.line).toBe('v1');
  });

  test('surfaces structured failed and unsupported InstallResult diagnostics instead of generic not_found', async () => {
    const devinFailedStub: ManagedRuntimeLike = {
      id: 'devin',
      installation: async (): Promise<InstallationSnapshot> => ({ kind: 'not_found' }),
      install: async (): Promise<InstallResult> => ({
        kind: 'failed',
        reason: 'not_found_after_install',
        exitCode: 0,
        output: 'Downloading devin...\nInstalled to /custom/path/devin (not on PATH)\n',
      }),
    };

    const failedOutcome = await installManagedRuntime('devin', {
      runtimes: { devin: devinFailedStub },
      platform: 'linux',
    });

    expect(failedOutcome.ok).toBe(false);
    expect(failedOutcome.action).toBe('failed');
    expect(failedOutcome.error).toContain('not_found_after_install');
    expect(failedOutcome.error).toContain('exit 0');
    expect(failedOutcome.error).toContain('/custom/path/devin');

    const devinUnsupportedStub: ManagedRuntimeLike = {
      id: 'devin',
      installation: async (): Promise<InstallationSnapshot> => ({ kind: 'not_found' }),
      install: async (): Promise<InstallResult> => ({
        kind: 'unsupported',
        reason: 'configuration',
        detail: '/Users/demo/.local/bin/devin exists and is not a symlink',
      }),
    };

    const unsupportedOutcome = await installManagedRuntime('devin', {
      runtimes: { devin: devinUnsupportedStub },
      platform: 'linux',
    });

    expect(unsupportedOutcome.ok).toBe(false);
    expect(unsupportedOutcome.action).toBe('unsupported');
    expect(unsupportedOutcome.error).toContain('configuration');
    expect(unsupportedOutcome.error).toContain('not a symlink');
  });
});
