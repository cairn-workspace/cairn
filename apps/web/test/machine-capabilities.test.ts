import { describe, expect, it } from 'vitest';
import { desktopControlOnline } from '../src/board/machine-capabilities.js';
import type { MachineRow } from '../src/fixtures/records.js';
import type { MachineTool } from '@cairn/shared';

const navigate = (ready: boolean): MachineTool => ({
  name: 'browser_navigate',
  inputSchema: { type: 'object' },
  ready,
});

const machine = (patch: Partial<MachineRow> = {}, machineTools?: MachineTool[]): MachineRow => ({
  id: 'm1',
  displayName: 'omarchy', registeredName: 'omarchy',
  online: true,
  capabilities: { mcpServers: [], skills: [], ...(machineTools ? { machineTools } : {}) },
  ...patch,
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

describe('desktop control follows the runner-hosted browser tool (s89)', () => {
  it('a runner reporting a ready browser_navigate is online for control, with or without a computer row', () => {
    expect(desktopControlOnline(machine({}, [navigate(true)]), null)).toBe(true);
    expect(desktopControlOnline(machine({}, [navigate(true)]), computer())).toBe(true);
  });

  it('a runner without a ready browser_navigate is not, even when its computer row is up', () => {
    expect(desktopControlOnline(machine(), computer())).toBe(false);
    expect(desktopControlOnline(machine({}, [navigate(false)]), computer())).toBe(false);
    expect(desktopControlOnline(machine({}, []), null)).toBe(false);
  });

  it('an offline runner or a failed computer is never online for control', () => {
    expect(desktopControlOnline(machine({ online: false }, [navigate(true)]), computer())).toBe(
      false,
    );
    expect(desktopControlOnline(machine({}, [navigate(true)]), computer(false))).toBe(false);
    expect(desktopControlOnline(machine({}, [navigate(true)]), computer(true, 'failed'))).toBe(
      false,
    );
  });
});
