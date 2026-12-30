import {
  mergeReportedCapabilities,
  parseReportedCapabilities,
  RUNNER_PROTOCOL_VERSION,
  runnerNeedsUpdate,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  buildOarRunnerPresenceCapabilities,
  probeComputerName,
  probeOsDistribution,
  probeOsVersion,
} from '../src/engine/machine-oar-runner/capabilities.js';

describe('OAR runner presence capabilities', () => {
  test('reports OS platform, arch, hostname, hardware and current runner protocol version', () => {
    const raw = buildOarRunnerPresenceCapabilities(
      {
        disk: { freeMb: 40_960, floorMb: 2_048, blocked: false, reclaimed: 0 },
        runtimes: {},
        release: {
          version: null,
          autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
        },
        machineTools: undefined,
        desktop: undefined,
      },
      {
        platform: 'linux',
        arch: 'x64',
        host: 'cairn-linux-box',
        cpuCores: 8,
        memoryTotalMb: 32_768,
        memoryAvailableMb: 16_384,
        loadAvg1: 0.42,
      },
    );

    const parsed = parseReportedCapabilities(raw);
    expect(parsed).toBeDefined();
    const persisted = mergeReportedCapabilities(null, parsed!);

    expect(persisted.osPlatform).toBe('linux');
    expect(persisted.arch).toBe('x64');
    expect(persisted.hostname).toBe('cairn-linux-box');
    expect(persisted.runnerProtocolVersion).toBe(RUNNER_PROTOCOL_VERSION);
    expect(runnerNeedsUpdate(persisted)).toBe(false);
    expect(persisted.hardware).toEqual({
      cpuCores: 8,
      memoryTotalMb: 32_768,
      memoryAvailableMb: 16_384,
      loadAvg1: 0.42,
      diskFreeMb: 40_960,
    });
  });

  test('a Mac reports the Computer Name people see in Finder, and the server keeps it beside the hostname', () => {
    const computerName = probeComputerName('darwin', () => '工作室的 Mac mini\n');
    const raw = buildOarRunnerPresenceCapabilities(
      {
        computerName,
        disk: { freeMb: 40_960, floorMb: 2_048, blocked: false, reclaimed: 0 },
        runtimes: {},
        release: {
          version: null,
          autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
        },
        machineTools: undefined,
        desktop: undefined,
      },
      { platform: 'darwin', arch: 'arm64', host: 'Studio-Mac-mini-9.local' },
    );

    const persisted = mergeReportedCapabilities(null, parseReportedCapabilities(raw)!);

    expect(persisted.computerName).toBe('工作室的 Mac mini');
    expect(persisted.hostname).toBe('Studio-Mac-mini-9.local');
    expect(probeComputerName('linux', () => 'never read')).toBeUndefined();
    expect(
      probeComputerName('darwin', () => {
        throw new Error('scutil missing');
      }),
    ).toBeUndefined();
  });

  test('detects Linux osDistribution from /etc/os-release and omits it when missing or malformed', () => {
    expect(probeOsDistribution('linux', () => 'ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04 LTS"\n')).toBe(
      'ubuntu',
    );
    expect(probeOsDistribution('linux', () => 'ID="arch"\nNAME="Arch Linux"\n')).toBe('arch');
    expect(probeOsDistribution('linux', () => 'ID=debian\n')).toBe('debian');
    expect(probeOsDistribution('linux', () => 'ID=fedora\n')).toBe('fedora');
    expect(probeOsDistribution('darwin', () => 'ID=ubuntu\n')).toBeUndefined();
    expect(
      probeOsDistribution('linux', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
    expect(probeOsDistribution('linux', () => 'ID="invalid distro"\n')).toBeUndefined();
    const raw = buildOarRunnerPresenceCapabilities(
      {
        osDistribution: probeOsDistribution('linux', () => 'ID=ubuntu\n'),
        disk: { freeMb: 40_960, floorMb: 2_048, blocked: false, reclaimed: 0 },
        runtimes: {},
        release: {
          version: null,
          autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
        },
        machineTools: undefined,
        desktop: undefined,
      },
      { platform: 'linux', arch: 'x64', host: 'ubuntu-box' },
    );
    expect(mergeReportedCapabilities(null, parseReportedCapabilities(raw)!).osDistribution).toBe(
      'ubuntu',
    );
  });
});

describe('OS version probe', () => {
  const release = (id: string, versionId?: string) =>
    `ID=${id}\n${versionId === undefined ? '' : `VERSION_ID="${versionId}"\n`}`;

  test('reads the Linux VERSION_ID as at most major.minor and omits it for rolling releases', () => {
    expect(probeOsVersion('linux', () => release('ubuntu', '24.04'))).toBe('24.04');
    expect(probeOsVersion('linux', () => release('debian', '12'))).toBe('12');
    expect(probeOsVersion('linux', () => release('alpine', '3.20.0'))).toBe('3.20');
    expect(probeOsVersion('linux', () => release('arch'))).toBeUndefined();
    expect(probeOsVersion('linux', () => release('ubuntu', 'bad version'))).toBeUndefined();
    expect(
      probeOsVersion('linux', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
  });

  test('maps the Windows kernel build to 10 or 11 and ignores other platforms', () => {
    expect(
      probeOsVersion(
        'win32',
        () => '',
        () => '10.0.22631',
      ),
    ).toBe('11');
    expect(
      probeOsVersion(
        'win32',
        () => '',
        () => '10.0.19045',
      ),
    ).toBe('10');
    expect(
      probeOsVersion(
        'win32',
        () => '',
        () => '6.3.9600',
      ),
    ).toBeUndefined();
    expect(probeOsVersion('darwin', () => release('ubuntu', '24.04'))).toBeUndefined();
  });

  test('reports osVersion beside osDistribution in presence capabilities', () => {
    const raw = buildOarRunnerPresenceCapabilities(
      {
        osDistribution: 'ubuntu',
        osVersion: '24.04',
        disk: { freeMb: 40_960, floorMb: 2_048, blocked: false, reclaimed: 0 },
        runtimes: {},
        release: {
          version: null,
          autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
        },
        machineTools: undefined,
        desktop: undefined,
      },
      { platform: 'linux', arch: 'x64', host: 'tw-dev' },
    );
    expect(mergeReportedCapabilities(null, parseReportedCapabilities(raw)!).osVersion).toBe(
      '24.04',
    );
  });
});
