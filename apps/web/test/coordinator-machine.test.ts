import { describe, expect, test } from 'vitest';
import { coordinatorMachine } from '../src/board/machines-panel.js';
import type { MachineRow } from '../src/fixtures/records.js';

const machine = (overrides: Partial<MachineRow> & { id: string; displayName: string }): MachineRow => ({
  registeredName: overrides.displayName,
  kind: 'remote',
  online: false,
  ...overrides,
});

describe('coordinatorMachine', () => {
  test('prefers an online default runner over an offline local machine or offline chief host', () => {
    const mini = machine({
      id: 'm-mini',
      displayName: "Ian's Mac mini",
      kind: 'local',
      online: false,
      chiefHost: true,
    });
    const linux = machine({
      id: 'm-linux',
      displayName: 'tw-dev',
      kind: 'remote',
      online: true,
      isDefault: true,
    });
    const otherOffline = machine({ id: 'm-old', displayName: 'old-box', kind: 'remote', online: false });

    expect(coordinatorMachine([mini, otherOffline, linux])?.id).toBe('m-linux');

  });

  test('prefers an online default runner over another online local machine when chiefHost is unset', () => {
    const localOnline = machine({ id: 'm-local', displayName: 'MacBook', kind: 'local', online: true });
    const remoteDefault = machine({
      id: 'm-default',
      displayName: 'tw-dev',
      kind: 'remote',
      online: true,
      isDefault: true,
    });
    expect(coordinatorMachine([localOnline, remoteDefault])?.id).toBe('m-default');
  });

  test('prefers an online chiefHost when present and falls back to any online machine before offline local', () => {
    const offlineLocal = machine({ id: 'm-mini', displayName: 'Mini', kind: 'local', online: false });
    const onlineRemote = machine({ id: 'm-rem', displayName: 'tw-dev', kind: 'remote', online: true });
    expect(coordinatorMachine([offlineLocal, onlineRemote])?.id).toBe('m-rem');

    const onlineChief = machine({
      id: 'm-chief',
      displayName: 'studioMac',
      kind: 'local',
      online: true,
      chiefHost: true,
    });
    expect(coordinatorMachine([offlineLocal, onlineRemote, onlineChief])?.id).toBe('m-chief');
  });

  test('falls back cleanly when every machine is offline', () => {
    const a = machine({ id: 'm-a', displayName: 'Alpha', kind: 'remote', online: false });
    const b = machine({ id: 'm-b', displayName: 'Beta', kind: 'local', online: false });
    const c = machine({ id: 'm-c', displayName: 'Gamma', kind: 'remote', online: false, isDefault: true });
    expect(coordinatorMachine([a, b, c])?.id).toBe('m-c');
    expect(coordinatorMachine([a, b])?.id).toBe('m-b');
    expect(coordinatorMachine([a])?.id).toBe('m-a');
    expect(coordinatorMachine([])).toBeNull();
  });
});
