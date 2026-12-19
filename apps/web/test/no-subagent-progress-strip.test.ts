import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const ROWS = resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx');
const CONVERSATION_DOC = resolve(import.meta.dirname, '../../../apps/web/design/surfaces/conversation.md');

describe('S11 Coordinator conversation removes subagent progress strip', () => {
  test('chief-message-rows renders no SubagentProgressList or subagent progress testids and conversation.md documents C26 exclusion', () => {
    const source = readFileSync(ROWS, 'utf8');
    expect(source).not.toContain('SubagentProgressList');
    expect(source).not.toContain('chief-subagent-progress');
    expect(source).not.toContain('chief-subagent-row');

    const doc = readFileSync(CONVERSATION_DOC, 'utf8');
    expect(doc).toContain('chief-subagent-progress');
  });
});
