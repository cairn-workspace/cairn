import { describe, expect, test } from 'vitest';
import {
  desktopReleaseManifestSchema,
  desktopUpdateFrom,
  isHotStampRunnerVersion,
  runnerPlatformKey,
  runnerReleaseManifestSchema,
  runnerUpdateFrom,
} from '../src/protocol/desktop-shell-release.js';

const SHA256_A = 'a'.repeat(64);
const SHA256_B = 'b'.repeat(64);

describe('desktop-shell-release', () => {
  test('desktopReleaseManifestSchema validates canonical semver and files', () => {
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: '0.2.0',
        files: {
          arm64: { name: 'Cairn-0.2.0-arm64.zip', size: 1024, sha256: SHA256_A },
        },
      }).success,
    ).toBe(true);
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: 'v0.2.0',
        files: {},
      }).success,
    ).toBe(false);
    expect(
      desktopReleaseManifestSchema.safeParse({
        version: 'not-a-version',
        files: {},
      }).success,
    ).toBe(false);
  });

  test('desktopUpdateFrom selects platform key and skips equal/older or missing files', () => {
    const manifest = {
      version: '0.2.5',
      files: {
        arm64: { name: 'Cairn-0.2.5-arm64.zip', size: 100, sha256: SHA256_A },
        'win-x64': { name: 'Cairn-0.2.5-win-x64.exe', size: 200, sha256: SHA256_B },
      },
    };
    expect(desktopUpdateFrom(manifest, '0.2.4', 'arm64', 'darwin')).toEqual({
      version: '0.2.5',
      url: 'https://github.com/xiechimon/cairn/releases/download/desktop-v0.2.5/Cairn-0.2.5-arm64.zip',
      size: 100,
      sha256: SHA256_A,
    });
    expect(desktopUpdateFrom(manifest, '0.2.4', 'x64', 'win32')).toEqual({
      version: '0.2.5',
      url: 'https://github.com/xiechimon/cairn/releases/download/desktop-v0.2.5/Cairn-0.2.5-win-x64.exe',
      size: 200,
      sha256: SHA256_B,
    });
    expect(desktopUpdateFrom(manifest, '0.2.4', 'x64', 'darwin')).toBeNull();
    expect(desktopUpdateFrom(manifest, '0.2.5', 'arm64', 'darwin')).toBeNull();
    expect(desktopUpdateFrom(manifest, '0.3.0', 'arm64', 'darwin')).toBeNull();
  });

  test('runnerReleaseManifestSchema validates canonical semver', () => {
    expect(
      runnerReleaseManifestSchema.safeParse({
        version: '0.2.0',
        files: {
          'darwin-arm64': {
            name: 'cairn-runner-0.2.0-darwin-arm64.tar.gz',
            size: 512,
            sha256: SHA256_A,
          },
        },
      }).success,
    ).toBe(true);
    expect(
      runnerReleaseManifestSchema.safeParse({
        version: 'v0.2.0',
        files: {},
      }).success,
    ).toBe(false);
  });

  test('runnerPlatformKey normalizes win32 to win and preserves darwin/linux', () => {
    expect(runnerPlatformKey('win32', 'x64')).toBe('win-x64');
    expect(runnerPlatformKey('darwin', 'arm64')).toBe('darwin-arm64');
    expect(runnerPlatformKey('linux', 'x64')).toBe('linux-x64');
  });

  test('isHotStampRunnerVersion identifies 0.2.0-hot.* builds only', () => {
    expect(isHotStampRunnerVersion(null)).toBe(false);
    expect(isHotStampRunnerVersion(undefined)).toBe(false);
    expect(isHotStampRunnerVersion('not-semver')).toBe(false);
    expect(isHotStampRunnerVersion('0.2.0-hot.123')).toBe(true);
    expect(isHotStampRunnerVersion('0.2.0')).toBe(false);
  });

  test('runnerUpdateFrom handles null/0.0.0, invalid currentVersion, hot-stamp escapes, and version ordering', () => {
    const stableManifest = {
      version: '0.1.9',
      files: {
        'darwin-arm64': {
          name: 'cairn-runner-0.1.9-darwin-arm64.tar.gz',
          size: 300,
          sha256: SHA256_A,
        },
      },
    };
    const hotManifest = {
      version: '0.2.0-hot.8',
      files: {
        'darwin-arm64': {
          name: 'cairn-runner-0.2.0-hot.8-darwin-arm64.tar.gz',
          size: 400,
          sha256: SHA256_B,
        },
      },
    };

    expect(runnerUpdateFrom(stableManifest, null, 'arm64', 'darwin')?.version).toBe('0.1.9');
    expect(runnerUpdateFrom(stableManifest, '0.0.0', 'arm64', 'darwin')?.version).toBe('0.1.9');
    expect(runnerUpdateFrom(stableManifest, 'bogus', 'arm64', 'darwin')).toBeNull();
    expect(runnerUpdateFrom(stableManifest, '0.2.0-hot.9', 'arm64', 'darwin')?.version).toBe(
      '0.1.9',
    );
    expect(runnerUpdateFrom(hotManifest, '0.2.0-hot.9', 'arm64', 'darwin')).toBeNull();
    expect(runnerUpdateFrom(stableManifest, '0.1.8', 'arm64', 'darwin')?.version).toBe('0.1.9');
    expect(runnerUpdateFrom(stableManifest, '0.1.9', 'arm64', 'darwin')).toBeNull();
    expect(runnerUpdateFrom(stableManifest, '0.2.0', 'arm64', 'darwin')).toBeNull();
    expect(runnerUpdateFrom(stableManifest, null, 'x64', 'darwin')).toBeNull();
  });
});
