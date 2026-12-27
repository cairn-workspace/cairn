import {
  formatMemorySection,
  formatProjectInstructionsSection,
  MEMORY_VERIFY_NOTE,
  stripTurnContext,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';

describe('turn-context helpers', () => {
  test('formatProjectInstructionsSection and formatMemorySection format headings cleanly', () => {
    const instr = formatProjectInstructionsSection('cairn', 'Run tests.');
    expect(instr).toBe('## 项目说明（cairn）\nRun tests.');

    const mem = formatMemorySection('## 记忆', [{ title: 'MEMORY.md', content: 'remember this' }]);
    expect(mem).toBe(`## 记忆\n${MEMORY_VERIFY_NOTE}\n- MEMORY.md: remember this`);

    const combined = `Check status\n\n${instr}\n\n${mem}`;
    expect(stripTurnContext(combined)).toBe('Check status');
  });
});
