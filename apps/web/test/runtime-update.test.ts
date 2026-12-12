import { describe, expect, test } from 'vitest';
import { streamEventQueryEffect } from '../src/api/sse-team-events.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('provider settings runtime update UI', () => {
  test('machine_presence SSE invalidates model-sources', () => {
    expect(
      streamEventQueryEffect(
        { type: 'machine_presence', teamId: 'team-1' },
        ['model-sources', 'team-1'],
        undefined,
      ),
    ).toBe('cancel');
  });

  test('runner row menu exposes Check for updates action backed by useCheckRuntimeUpdates', () => {
    const rowSrc = readFileSync(
      resolve(import.meta.dirname, '../src/resources/machine-row.tsx'),
      'utf8',
    );
    const hooksSrc = readFileSync(resolve(import.meta.dirname, '../src/api/hooks.ts'), 'utf8');
    expect(rowSrc).toContain('machine-menu-check-updates');
    expect(rowSrc).toContain('useCheckRuntimeUpdates');
    expect(hooksSrc).toContain('/providers/runtimes/check-updates');
  });
});
