import { describe, expect, test } from 'vitest';
import { compactionWindow } from '../src/runtime/conversations/compaction-window.js';

describe('compaction-window', () => {
  test('compactionWindow scales uniformly by context window without per-model Haiku hardcoding', () => {
    expect(compactionWindow(200_000, 'anthropic/claude-haiku-5-5').backgroundAt).toBe(150_000);
    expect(compactionWindow(272_000, 'anthropic/claude-sonnet-5-5').backgroundAt).toBe(222_848);
    expect(compactionWindow(400_000, 'openai/gpt-5.4').backgroundAt).toBe(300_000);
    expect(compactionWindow(1_000_000, 'anthropic/claude-haiku-5-5').backgroundAt).toBe(367_000);
    expect(compactionWindow(1_000_000, 'anthropic/claude-opus-5-5').backgroundAt).toBe(367_000);
  });
});
