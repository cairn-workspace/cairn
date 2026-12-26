import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { COORDINATOR_CORE_TOOL_NAMES } from '../src/services/coordinator/oar-coordinator-mcp.js';

test('every Coordinator tool has a readable name in the work log', () => {
  const labels = readFileSync(
    new URL('../../nsh/src/lib/work-trace-tools.ts', import.meta.url),
    'utf8',
  );
  const names = new Set<string>([
    ...COORDINATOR_CORE_TOOL_NAMES,
    'search_history',
    'find_thread',
    'read_thread',
  ]);
  expect([...names].filter((name) => !labels.includes(`case "${name}":`))).toEqual([]);
});
