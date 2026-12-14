import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('coordinator schedule tool guidance', () => {
  test('automations tool description and chief prompt explicitly map scheduling/cron requests to automations', () => {
    const mcpSrc = readFileSync(
      join(ROOT, 'apps/server/src/services/oar-coordinator-mcp.ts'),
      'utf8',
    );
    const promptSrc = readFileSync(join(ROOT, 'apps/server/src/services/chief/prompts.ts'), 'utf8');

    const automationsMatch = /name:\s*'automations',\s*description:\s*'([^']+)'/.exec(mcpSrc);
    expect(automationsMatch).not.toBeNull();
    expect(automationsMatch?.[1]).toMatch(/schedule/i);
    expect(automationsMatch?.[1]).toMatch(/cron/i);
    expect(promptSrc).toContain('automations');
    expect(promptSrc).toMatch(/Schedules use only the workspace[^\n]*automations/);
  });
});
