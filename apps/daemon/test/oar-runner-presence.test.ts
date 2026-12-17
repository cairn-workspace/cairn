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
} from '../src/machine-oar-runner.js';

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
});
