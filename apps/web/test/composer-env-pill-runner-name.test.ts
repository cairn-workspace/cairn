import type { MachineRecord } from '@cairn/shared';
import { expect, test } from 'vitest';
import { toMachineView } from '../src/api/machine-view.js';
import { envPillLabel } from '../src/chief/env-pill-label.js';

const runner = (id: string, name: string, computerName?: string): MachineRecord => ({
  id,
  teamId: 'team-1',
  name,
  hostname: name,
  kind: 'remote',
  online: true,
  lastSeenAt: 1,
  latestCliVersion: null,
  enabledRuntimes: [],
  capabilities: {
    mcpServers: [],
    skills: [],
    hostname: name,
    ...(computerName !== undefined ? { computerName } : {}),
  },
});

test('the composer chip names the runner by its computer name, not its mDNS hostname', () => {
  const online = [
    toMachineView(runner('m1', 'Ians-Mac-mini.local', 'Ian’s Mac mini')),
    toMachineView(runner('m2', 'xmonsMac-3574.local', "xmon's MacBook Air")),
    toMachineView(runner('m3', 'tw-dev')),
  ];
  expect(envPillLabel('Sonnet', online)).toBe('Sonnet · Ian’s Mac mini +2');
  expect(envPillLabel(null, online.slice(0, 1))).toBe('Ian’s Mac mini');
  expect(envPillLabel('Sonnet', online.slice(2))).toBe('Sonnet · tw-dev');
  expect(envPillLabel('Sonnet', [])).toBe('Sonnet');
});
