import { describe, expect, it } from 'vitest';
import {
  cleanMachineDisplayName,
  isInternalRunner,
  machineDisplayName,
} from '../src/tools/machine-display-name.js';

type Caps = NonNullable<Parameters<typeof cleanMachineDisplayName>[0]['capabilities']>;
const caps = (extra: Caps) => extra;

describe('cleanMachineDisplayName: macOS', () => {
  it('uses the friendly computer name when the runner kept its detected host name', () => {
    expect(
      cleanMachineDisplayName({
        name: 'Studio-Mac-mini-9.local',
        capabilities: caps({
          osPlatform: 'darwin',
          hostname: 'Studio-Mac-mini-9.local',
          computerName: 'Mac mini',
        }),
      }),
    ).toBe('Mac mini');
    expect(
      cleanMachineDisplayName({
        name: 'macbook-air.local',
        capabilities: caps({
          osPlatform: 'darwin',
          hostname: 'macbook-air.local',
          computerName: 'MacBook Air',
        }),
      }),
    ).toBe('MacBook Air');
  });

  it('strips the .local suffix when no computer name was reported', () => {
    expect(
      cleanMachineDisplayName({
        name: 'foo.local',
        capabilities: caps({ osPlatform: 'darwin', hostname: 'foo.local' }),
      }),
    ).toBe('foo');
  });

  it('strips the mDNS conflict suffix from a host name and from a computer name', () => {
    expect(
      cleanMachineDisplayName({
        name: 'Mac-mini-2',
        capabilities: caps({ osPlatform: 'darwin', hostname: 'Mac-mini-2' }),
      }),
    ).toBe('Mac-mini');
    expect(
      cleanMachineDisplayName({
        name: 'Mac-mini-2.local',
        capabilities: caps({
          osPlatform: 'darwin',
          hostname: 'Mac-mini-2.local',
          computerName: 'Mac mini (2)',
        }),
      }),
    ).toBe('Mac mini');
  });
});

describe('cleanMachineDisplayName: Windows', () => {
  it('replaces a raw DESKTOP-* host name with the Windows version', () => {
    expect(
      cleanMachineDisplayName({
        name: 'DESKTOP-8K2J9A',
        capabilities: caps({
          osPlatform: 'windows',
          hostname: 'DESKTOP-8K2J9A',
          osVersion: '11',
        }),
      }),
    ).toBe('Windows 11');
    expect(
      cleanMachineDisplayName({
        name: 'DESKTOP-8K2J9A',
        capabilities: caps({ osPlatform: 'windows', hostname: 'DESKTOP-8K2J9A', osVersion: '10' }),
      }),
    ).toBe('Windows 10');
  });

  it('falls back to Windows when the runner did not report a version', () => {
    expect(
      cleanMachineDisplayName({
        name: 'DESKTOP-8K2J9A',
        capabilities: caps({ osPlatform: 'windows', hostname: 'DESKTOP-8K2J9A' }),
      }),
    ).toBe('Windows');
  });
});

describe('cleanMachineDisplayName: Linux', () => {
  it('names the distribution and version, never the internal host name', () => {
    const ubuntu = cleanMachineDisplayName({
      name: 'tw-dev',
      capabilities: caps({
        osPlatform: 'linux',
        hostname: 'tw-dev',
        osDistribution: 'ubuntu',
        osVersion: '24.04',
      }),
    });
    expect(ubuntu).toBe('Ubuntu 24.04');
    expect(ubuntu).not.toContain('tw-dev');
    expect(
      cleanMachineDisplayName({
        name: 'build-7',
        capabilities: caps({
          osPlatform: 'linux',
          hostname: 'build-7',
          osDistribution: 'debian',
          osVersion: '12',
        }),
      }),
    ).toBe('Debian 12');
    expect(
      cleanMachineDisplayName({
        name: 'box',
        capabilities: caps({ osPlatform: 'linux', hostname: 'box', osDistribution: 'arch' }),
      }),
    ).toBe('Arch Linux');
  });

  it('treats the "<host> runner" enrollment name as the detected name', () => {
    expect(
      cleanMachineDisplayName({
        name: 'tw-dev runner',
        capabilities: caps({
          osPlatform: 'linux',
          hostname: 'tw-dev',
          osDistribution: 'ubuntu',
          osVersion: '24.04',
        }),
      }),
    ).toBe('Ubuntu 24.04');
  });

  it('falls back to Linux for an unknown or unreported distribution', () => {
    expect(
      cleanMachineDisplayName({
        name: '10.0.0.5',
        capabilities: caps({ osPlatform: 'linux', hostname: '10.0.0.5' }),
      }),
    ).toBe('Linux');
    expect(
      cleanMachineDisplayName({
        name: 'x',
        capabilities: caps({ osPlatform: 'linux', hostname: 'x', osDistribution: 'plan9ish' }),
      }),
    ).toBe('Linux');
  });
});

describe('cleanMachineDisplayName: user alias', () => {
  it('keeps a name the owner set, whatever the platform', () => {
    expect(
      cleanMachineDisplayName({
        name: 'Build box',
        capabilities: caps({
          osPlatform: 'linux',
          hostname: 'tw-dev',
          osDistribution: 'ubuntu',
          osVersion: '24.04',
        }),
      }),
    ).toBe('Build box');
    expect(
      cleanMachineDisplayName({
        name: 'Office PC',
        capabilities: caps({ osPlatform: 'windows', hostname: 'DESKTOP-8K2J9A', osVersion: '11' }),
      }),
    ).toBe('Office PC');
    expect(
      cleanMachineDisplayName({
        name: 'Studio',
        capabilities: caps({
          osPlatform: 'darwin',
          hostname: 'foo.local',
          computerName: 'Mac mini',
        }),
      }),
    ).toBe('Studio');
  });

  it('keeps the stored name when nothing proves it was auto-detected', () => {
    expect(cleanMachineDisplayName({ name: 'tw-dev', capabilities: null })).toBe('tw-dev');
    expect(cleanMachineDisplayName({ name: 'mac-studio', capabilities: caps({}) })).toBe(
      'mac-studio',
    );
  });
});

describe('isInternalRunner', () => {
  it('flags verification runners by name and internal-tagged runners', () => {
    expect(isInternalRunner({ name: 'verify-mac-e7005f22' })).toBe(true);
    expect(isInternalRunner({ name: 'Verify-Mac-A1' })).toBe(true);
    expect(isInternalRunner({ name: 'Studio', tags: ['macos', 'internal'] })).toBe(true);
    expect(isInternalRunner({ name: 'Studio', tags: ['macos'] })).toBe(false);
    expect(isInternalRunner({ name: 'Mac mini', tags: null })).toBe(false);
  });
});

describe('machineDisplayName (owner-facing) is unchanged', () => {
  it('still prefers the computer name for a detected host name and keeps other names', () => {
    expect(
      machineDisplayName({
        name: 'macmini.local',
        capabilities: { computerName: 'Ian’s Mac mini', hostname: 'macmini.local' },
      }),
    ).toBe('Ian’s Mac mini');
    const linux = { hostname: 'tw-dev', osPlatform: 'linux' };
    expect(machineDisplayName({ name: 'tw-dev', capabilities: linux })).toBe('tw-dev');
  });
});
