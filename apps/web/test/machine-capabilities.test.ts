import { describe, expect, it } from 'vitest';
import {
  desktopControlInstalled,
  desktopControlOnline,
} from '../src/board/machine-capabilities.js';
import type { MachineRow } from '../src/fixtures/records.js';

const machine = (patch: Partial<MachineRow> = {}): MachineRow => ({
  id: 'm1',
  name: 'omarchy',
  online: true,
  ...patch,
});

const browserTools = (ready = true) => ({
  mcpServers: [],
  skills: [],
  machineTools: [
    {
      name: 'browser_navigate',
      description: 'Open a URL in the machine browser.',
      inputSchema: { type: 'object' },
      ready,
      ...(ready ? {} : { unavailableReason: 'Chrome is not installed on this computer' }),
    },
  ],
});

const computer = (online = true, state: 'running' | 'stopped' | 'failed' = 'running') => ({
  id: 'c1',
  scopeKey: 'chief:1',
  state,
  controlHolder: 'none' as const,
  handoffReason: null,
  kind: 'orb' as const,
  download: null,
  machine: { id: 'm1', name: 'omarchy', online },
  activity: null,
});

describe('machine computer capability badges', () => {
  it('desktop control is installed only when the machine lists a ready browser_navigate tool', () => {
    expect(desktopControlInstalled(machine(), null)).toBe(false);
    expect(desktopControlInstalled(machine({ capabilities: browserTools(false) }), null)).toBe(false);
    expect(desktopControlInstalled(machine({ capabilities: browserTools() }), null)).toBe(true);
    expect(desktopControlInstalled(machine(), computer())).toBe(false);
  });

  it('desktop control is online only while the machine is online and the browser tool or live computer is usable', () => {
    expect(desktopControlOnline(machine({ online: false, capabilities: browserTools() }), null)).toBe(false);
    expect(desktopControlOnline(machine({ capabilities: browserTools(false) }), null)).toBe(false);
    expect(desktopControlOnline(machine({ capabilities: browserTools() }), null)).toBe(true);
    expect(desktopControlOnline(machine(), computer())).toBe(false);
    expect(desktopControlOnline(machine({ capabilities: browserTools() }), computer(false))).toBe(false);
    expect(desktopControlOnline(machine({ capabilities: browserTools() }), computer(true, 'failed'))).toBe(false);
    expect(desktopControlOnline(machine({ capabilities: browserTools() }), computer())).toBe(true);
  });
});
