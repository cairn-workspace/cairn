import { describe, expect, test } from 'vitest';
import {
  missingPresetGroups,
  PARITY_STATES,
  parityDefects,
  parityRow,
  QUOTA_SOURCES,
  REQUIRED_PARITY_IDS,
  RUNTIME_PARITY,
  RUNTIME_PARITY_COLUMNS,
} from '../src/contracts/runtime-parity.js';
import { MODEL_SOURCE_RUNTIMES } from '../src/models/model-source.js';
import { PROVIDER_PRESET_IDS } from '../src/models/provider.js';
import { PROVIDER_PRESET_GROUP, SUBSCRIPTION_PRESET_IDS } from '../src/models/provider-presets.js';

describe('runtime parity table', () => {
  test('every runtime and subscription preset declares every column', () => {
    expect(parityDefects()).toEqual([]);
  });

  test('a new runtime without a row is a defect naming the runtime', () => {
    const rows = RUNTIME_PARITY.filter((row) => row.runtime !== 'devin');
    expect(parityDefects(rows)).toContainEqual({
      id: 'devin',
      problem: 'missing parity row',
    });
  });

  test('a new subscription preset without a row is a defect naming the preset', () => {
    const rows = RUNTIME_PARITY.filter((row) => row.presetId !== 'opencode-go');
    expect(parityDefects(rows)).toContainEqual({
      id: 'opencode-go',
      problem: 'missing parity row',
    });
  });

  test('a new preset missing from the Add provider groups is named', () => {
    const groups: Record<string, string> = { ...PROVIDER_PRESET_GROUP };
    delete groups.opencode;
    expect(missingPresetGroups(groups)).toEqual(['opencode']);
  });

  test('a row missing a column, an empty detail or a gap without an owner is a defect', () => {
    const [first] = RUNTIME_PARITY;
    if (first === undefined) throw new Error('empty parity table');
    const { coordinator: _dropped, ...rest } = first.cells;
    const rows = [
      ...RUNTIME_PARITY.filter((row) => row.id !== first.id),
      { ...first, cells: rest as typeof first.cells },
      {
        ...first,
        id: 'fixture',
        presetId: undefined,
        runtime: undefined,
        cells: { ...first.cells, quota: { state: 'same' as const, detail: '  ' } },
      },
      {
        ...first,
        id: 'fixture-gap',
        presetId: undefined,
        runtime: undefined,
        cells: { ...first.cells, ownerMcp: { state: 'gap' as const, detail: 'gap' } },
      },
    ];
    expect(parityDefects(rows)).toEqual([
      { id: first.id, column: 'coordinator', problem: 'missing cell' },
      { id: 'fixture', column: 'quota', problem: 'empty detail' },
      { id: 'fixture-gap', column: 'ownerMcp', problem: 'gap without owner' },
    ]);
  });

  test('the required ids are exactly the runtimes and subscription presets', () => {
    expect(new Set(REQUIRED_PARITY_IDS)).toEqual(
      new Set([...MODEL_SOURCE_RUNTIMES, ...SUBSCRIPTION_PRESET_IDS]),
    );
    for (const id of REQUIRED_PARITY_IDS) expect(parityRow(id)).toBeDefined();
  });

  test('every row names a known quota source and every cell a known state', () => {
    for (const row of RUNTIME_PARITY) {
      expect(QUOTA_SOURCES).toContain(row.quotaSource);
      for (const column of RUNTIME_PARITY_COLUMNS) {
        expect(PARITY_STATES).toContain(row.cells[column].state);
      }
      if (row.presetId !== undefined) {
        expect(row.presetId).toBe(row.id);
        expect(PROVIDER_PRESET_IDS as readonly string[]).toContain(row.id);
      }
    }
  });

  test('the subscription group and the parity table name the same presets', () => {
    const grouped = PROVIDER_PRESET_IDS.filter(
      (id) => PROVIDER_PRESET_GROUP[id] === 'subscription',
    );
    expect(new Set(grouped)).toEqual(new Set(SUBSCRIPTION_PRESET_IDS));
  });
});
