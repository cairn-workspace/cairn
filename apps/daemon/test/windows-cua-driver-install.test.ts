import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createDesktopController,
  probeDesktop,
  resolveCuaDriverBinary,
} from '../src/machine/desktop/desktop-stream.js';
import { downloadAndInstallCuaRelease } from '../src/machine/desktop/desktop-stream-cua-installer.js';
import {
  CUA_DRIVER_RELEASES,
  CUA_DRIVER_VERSION,
  cuaReleaseFor,
} from '../src/machine/desktop/desktop-stream-types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Windows cua-driver release pins, discovery, and zip install (#6714)', () => {
  test('pins verified upstream Windows x64 and arm64 zip releases in CUA_DRIVER_RELEASES', () => {
    const x64 = cuaReleaseFor('win32', 'x64');
    const arm64 = cuaReleaseFor('win32', 'arm64');

    expect(x64).toEqual(CUA_DRIVER_RELEASES['win32-x64']);
    expect(x64).toEqual({
      version: CUA_DRIVER_VERSION,
      url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
      sha256: '6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3',
      archiveFormat: 'zip',
    });

    expect(arm64).toEqual(CUA_DRIVER_RELEASES['win32-arm64']);
    expect(arm64).toEqual({
      version: CUA_DRIVER_VERSION,
      url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64-binary.zip`,
      sha256: '61699be20963de8b535d60717da7c5205e416656da2d4e112dd13ccf46590190',
      archiveFormat: 'zip',
    });
  });

  test('resolveCuaDriverBinary discovers cua-driver.exe across standard Windows paths and PATH', () => {
    const root = makeTempDir('cairn-win-cua-');
    const cairnHome = join(root, 'cairn');
    const cairnBinDir = join(cairnHome, 'tools', 'cua-driver', 'current');
    mkdirSync(cairnBinDir, { recursive: true });
    const cairnExe = join(cairnBinDir, 'cua-driver.exe');
    writeFileSync(cairnExe, 'MZ');

    expect(resolveCuaDriverBinary({ platform: 'win32', cairnHome, env: {} })).toBe(cairnExe);

    const userProfile = join(root, 'user');
    const profileBinDir = join(userProfile, '.cua-driver', 'packages', 'current');
    mkdirSync(profileBinDir, { recursive: true });
    const profileExe = join(profileBinDir, 'cua-driver.exe');
    writeFileSync(profileExe, 'MZ');

    expect(resolveCuaDriverBinary({ platform: 'win32', env: { USERPROFILE: userProfile } })).toBe(
      profileExe,
    );

    const localAppData = join(root, 'localappdata');
    const localBinDir = join(localAppData, 'Programs', 'cua-driver');
    mkdirSync(localBinDir, { recursive: true });
    const localExe = join(localBinDir, 'cua-driver.exe');
    writeFileSync(localExe, 'MZ');

    expect(resolveCuaDriverBinary({ platform: 'win32', env: { LOCALAPPDATA: localAppData } })).toBe(
      localExe,
    );

    const pathDir1 = join(root, 'path1');
    const pathDir2 = join(root, 'path2');
    mkdirSync(pathDir1, { recursive: true });
    mkdirSync(pathDir2, { recursive: true });
    const pathExe = join(pathDir2, 'cua-driver.exe');
    writeFileSync(pathExe, 'MZ');

    expect(
      resolveCuaDriverBinary({ platform: 'win32', env: { PATH: `${pathDir1};${pathDir2}` } }),
    ).toBe(pathExe);

    expect(
      resolveCuaDriverBinary({
        platform: 'win32',
        env: {},
        hasBinary: (name) => name === 'cua-driver.exe',
      }),
    ).toBe('cua-driver.exe');

    expect(resolveCuaDriverBinary({ platform: 'win32', env: {} })).toBeNull();
  });

  test('probeDesktop reports not-installed with auto=true on win32 when absent and ready when installed', () => {
    const root = makeTempDir('cairn-win-probe-');
    expect(
      probeDesktop({ platform: 'win32', arch: 'x64', cairnHome: root, env: {} }),
    ).toMatchObject({ ready: false, reason: 'not-installed', install: { auto: true } });

    const binDir = join(root, 'tools', 'cua-driver', 'current');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'cua-driver.exe'), 'MZ');

    expect(probeDesktop({ platform: 'win32', arch: 'x64', cairnHome: root, env: {} })).toEqual({
      ready: true,
      nextStep: null,
    });
  });

  test('downloadAndInstallCuaRelease extracts Windows zip archive and installs cua-driver.exe', async () => {
    const cairnHome = makeTempDir('cairn-win-install-');
    const archiveBytes = Buffer.from('fake-win-cua-zip-payload');
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
    const calls: Array<{ command: string; args: readonly string[] }> = [];

    await downloadAndInstallCuaRelease({
      platform: 'win32',
      arch: 'x64',
      cairnHome,
      release: {
        version: CUA_DRIVER_VERSION,
        url: `https://releases.example/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
        sha256,
        archiveFormat: 'zip',
      },
      fetchImpl: (async () =>
        new Response(archiveBytes, {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        })) as typeof fetch,
      execCmd: async (command, args) => {
        calls.push({ command, args });
        if (command === 'tar' && args[0] === '-xf') {
          const unpackedDir = args[args.indexOf('-C') + 1] ?? '';
          mkdirSync(join(unpackedDir, 'bin'), { recursive: true });
          writeFileSync(join(unpackedDir, 'bin', 'cua-driver.exe'), 'MZ');
          return { stdout: '' };
        }
        if (command.endsWith('cua-driver.exe') && args[0] === '--version') {
          return { stdout: `cua-driver ${CUA_DRIVER_VERSION}\n` };
        }
        throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
      },
      closeMcpClient: async () => {},
      resolveBinary: () => null,
    });

    expect(calls[0]?.command).toBe('tar');
    expect(calls[0]?.args[0]).toBe('-xf');
    expect(calls[0]?.args[1]).toMatch(/cua-driver\.zip$/);

    const installed = resolveCuaDriverBinary({ platform: 'win32', cairnHome, env: {} });
    expect(installed).toBe(join(cairnHome, 'tools', 'cua-driver', 'current', 'cua-driver.exe'));
    expect(installed !== null && existsSync(installed)).toBe(true);
  });

  test('createDesktopController on win32 auto-attempts pinned release and install() wires tool driver', async () => {
    const autoHome = makeTempDir('cairn-win-auto-');
    const fetchedUrls: string[] = [];
    let resolveFetched: (() => void) | undefined;
    const fetched = new Promise<void>((resolve) => {
      resolveFetched = resolve;
    });
    const autoController = createDesktopController({
      cairnHome: autoHome,
      platform: 'win32',
      arch: 'x64',
      env: {},
      autoInstall: true,
      fetchImpl: (async (url) => {
        fetchedUrls.push(String(url));
        resolveFetched?.();
        return new Response('offline', { status: 503 });
      }) as typeof fetch,
    });
    try {
      await Promise.race([
        fetched,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error('timed out waiting for auto-install fetch')),
            2_000,
          );
          timer.unref?.();
        }),
      ]);
      expect(fetchedUrls).toEqual([CUA_DRIVER_RELEASES['win32-x64']?.url]);
    } finally {
      await autoController.close();
    }

    const cairnHome = makeTempDir('cairn-win-ctrl-');
    const archiveBytes = Buffer.from('ctrl-win-cua-zip-payload');
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');

    const controller = createDesktopController({
      cairnHome,
      platform: 'win32',
      arch: 'x64',
      env: {},
      releaseOverride: {
        version: CUA_DRIVER_VERSION,
        url: `https://releases.example/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
        sha256,
        archiveFormat: 'zip',
      },
      fetchImpl: (async () =>
        new Response(archiveBytes, {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        })) as typeof fetch,
      execCommand: async (command, args) => {
        if (command === 'tar' && args[0] === '-xf') {
          const unpackedDir = args[args.indexOf('-C') + 1] ?? '';
          writeFileSync(join(unpackedDir, 'cua-driver.exe'), 'MZ');
          return { stdout: '', stderr: '' };
        }
        if (command.endsWith('cua-driver.exe') && args[0] === '--version') {
          return { stdout: `cua-driver ${CUA_DRIVER_VERSION}\n`, stderr: '' };
        }
        throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
      },
    });

    try {
      const state = await controller.install();
      expect(state).toEqual({ ready: true, nextStep: null });
      const resolved = controller.resolveToolDriver();
      expect(resolved.unavailableReason).toBeNull();
      expect(resolved.binary).toBe(
        join(cairnHome, 'tools', 'cua-driver', 'current', 'cua-driver.exe'),
      );
    } finally {
      await controller.close();
    }
  });
});
