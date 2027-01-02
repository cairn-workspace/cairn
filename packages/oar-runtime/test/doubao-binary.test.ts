import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DOUBAO_BIN_ENV,
  DOUBAO_INSTALL_SOURCE,
  DOUBAO_NPM_PACKAGE,
  doubaoInstallPrefix,
  doubaoManagedBinary,
  resolveDoubaoBinary,
} from '../src/harnesses/doubao-binary.js';

describe('doubao-binary', () => {
  it('exposes the expected package and env constants', () => {
    expect(DOUBAO_BIN_ENV).toBe('OAR_DOUBAO_BIN');
    expect(DOUBAO_NPM_PACKAGE).toBe('@bytedance/doubao-cli');
    expect(DOUBAO_INSTALL_SOURCE).toBe('https://www.npmjs.com/package/@bytedance/doubao-cli');
  });

  it('computes install prefix and managed binary for POSIX and win32', () => {
    expect(
      doubaoInstallPrefix({
        platform: 'linux',
        env: { HOME: '/home/tester', USERPROFILE: 'C:\\Users\\Wrong' },
      }),
    ).toBe('/home/tester/.local');
    expect(
      doubaoManagedBinary({
        platform: 'darwin',
        env: { HOME: '/Users/tester' },
      }),
    ).toBe('/Users/tester/.local/bin/doubao');

    expect(
      doubaoInstallPrefix({
        platform: 'win32',
        env: { USERPROFILE: 'C:\\Users\\Tester', HOME: '/ignored' },
      }),
    ).toBe('C:\\Users\\Tester\\.local');
    expect(
      doubaoManagedBinary({
        platform: 'win32',
        env: { USERPROFILE: 'C:\\Users\\Tester' },
      }),
    ).toBe('C:\\Users\\Tester\\.local\\doubao.cmd');
  });

  it('prefers explicit homeDir and falls back to os.homedir when env home is blank', () => {
    expect(
      doubaoManagedBinary({
        platform: 'linux',
        homeDir: '/custom/home',
        env: { HOME: '/ignored/home' },
      }),
    ).toBe('/custom/home/.local/bin/doubao');

    expect(
      doubaoInstallPrefix({
        platform: 'linux',
        env: { HOME: '   ' },
      }),
    ).toBe(posix.join(homedir(), '.local'));

    expect(
      doubaoInstallPrefix({
        platform: 'win32',
        env: { USERPROFILE: '' },
      }),
    ).toBe(win32.join(homedir(), '.local'));
  });

  it('honors OAR_DOUBAO_BIN strictly without falling through when missing', () => {
    const managed = '/home/tester/.local/bin/doubao';
    expect(
      resolveDoubaoBinary({
        platform: 'linux',
        homeDir: '/home/tester',
        env: { [DOUBAO_BIN_ENV]: '  /opt/custom/doubao  ' },
        exists: (p) => p === '/opt/custom/doubao' || p === managed,
      }),
    ).toBe('/opt/custom/doubao');

    expect(
      resolveDoubaoBinary({
        platform: 'linux',
        homeDir: '/home/tester',
        env: { [DOUBAO_BIN_ENV]: '/opt/missing/doubao' },
        exists: (p) => p === managed,
      }),
    ).toBeNull();
  });

  it('ignores blank OAR_DOUBAO_BIN, prefers managed binary, and falls back to PATH', () => {
    const managed = '/home/tester/.local/bin/doubao';
    const pathBin = '/usr/local/bin/doubao';

    expect(
      resolveDoubaoBinary({
        platform: 'linux',
        homeDir: '/home/tester',
        env: { [DOUBAO_BIN_ENV]: '   ', PATH: '/usr/local/bin' },
        exists: (p) => p === managed || p === pathBin,
      }),
    ).toBe(managed);

    expect(
      resolveDoubaoBinary({
        platform: 'linux',
        homeDir: '/home/tester',
        env: { PATH: '/usr/local/bin' },
        exists: (p) => p === pathBin,
      }),
    ).toBe(pathBin);

    expect(
      resolveDoubaoBinary({
        platform: 'linux',
        homeDir: '/home/tester',
        env: { PATH: '/usr/local/bin' },
        exists: () => false,
      }),
    ).toBeNull();
  });
});
