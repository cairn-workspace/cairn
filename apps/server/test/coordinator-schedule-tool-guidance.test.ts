import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('coordinator schedule tool guidance', () => {
  test('automations tool description explicitly maps scheduling and cron requests', () => {
    const mcpSrc = readFileSync(
      join(ROOT, 'apps/server/src/services/coordinator/oar-coordinator-mcp.ts'),
      'utf8',
    );

    const automationsMatch = /name:\s*TOOL_NAMES\.automations,\s*description:\s*'([^']+)'/.exec(
      mcpSrc,
    );
    expect(automationsMatch).not.toBeNull();
    expect(automationsMatch?.[1]).toMatch(/schedule/i);
    expect(automationsMatch?.[1]).toMatch(/cron/i);
  });
});
