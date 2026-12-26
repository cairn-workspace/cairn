import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';

test('every Coordinator tool has a readable name in the work log', () => {
  const labels = readFileSync(
    new URL('../../nsh/src/lib/work-trace-tools.ts', import.meta.url),
    'utf8',
  );
  const registeredAliases = new Set<string>(
    [...labels.matchAll(/aliases:\s*\[([^\]]*)\]/g)].flatMap((match) =>
      [...(match[1] ?? '').matchAll(/"([^"]+)"/g)]
        .map((alias) => alias[1])
        .filter((alias): alias is string => alias !== undefined),
    ),
  );
  const names = new Set<string>([
    ...COORDINATOR_CORE_TOOL_NAMES,
    ...COORDINATOR_ALWAYS_LOAD_TOOL_NAMES,
  ]);
  expect([...names].filter((name) => !registeredAliases.has(name))).toEqual([]);
});
