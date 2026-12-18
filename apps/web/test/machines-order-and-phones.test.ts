import { describe, expect, it } from 'vitest';
import type { MachineRow } from '../src/fixtures/records.js';
import { orderMachines } from '../src/resources/machine-order.js';

function row(id: string, patch: Partial<MachineRow> = {}): MachineRow {
  return {
    id,
    kind: 'remote',
    displayName: id, registeredName: id,
    online: true,
    ...patch,
  };
}

describe('orderMachines', () => {
  it('places the default runner first, then online runners, then offline runners', () => {
    const input = [
      row('local-mac', { kind: 'local', online: true }),
      row('stale-dup', { online: false }),
      row('mac-mini', { online: true }),
      row('linux-box', { online: true }),
      row('old-laptop', { online: false }),
    ];
    expect(orderMachines(input, 'mac-mini').map((m) => m.id)).toEqual([
      'mac-mini',
      'local-mac',
      'linux-box',
      'stale-dup',
      'old-laptop',
    ]);
  });

  it('keeps an offline default runner first ahead of online runners', () => {
    const input = [
      row('online-a', { online: true }),
      row('offline-default', { online: false }),
      row('online-b', { online: true }),
    ];
    expect(orderMachines(input, 'offline-default').map((m) => m.id)).toEqual([
      'offline-default',
      'online-a',
      'online-b',
    ]);
  });

  it('preserves relative order within online and offline tiers when no default is set', () => {
    const input = [
      row('off-1', { online: false }),
      row('on-1', { kind: 'local', online: true }),
      row('off-2', { online: false }),
      row('on-2', { online: true }),
    ];
    expect(orderMachines(input, null).map((m) => m.id)).toEqual([
      'on-1',
      'on-2',
      'off-1',
      'off-2',
    ]);
  });
});
