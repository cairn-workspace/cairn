import { describe, expect, test } from 'vitest';
import { isClaudeModelSpec, parseClaudeJsonOutput } from './cli-model.js';

describe('cli-model helper', () => {
  test('isClaudeModelSpec recognizes claude/<model> specs only', () => {
    expect(isClaudeModelSpec('claude/haiku')).toBe(true);
    expect(isClaudeModelSpec('claude/sonnet')).toBe(true);
    expect(isClaudeModelSpec('claude/')).toBe(false);
    expect(isClaudeModelSpec('opencode/deepseek-v4.1-flash-free')).toBe(false);
  });

  test('parseClaudeJsonOutput parses valid JSON and accounts token usage', () => {
    const out = JSON.stringify({
      is_error: false,
      result: '{"tool_calls":[],"content":"OK"}',
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 590,
        cache_read_input_tokens: 100,
        output_tokens: 9,
      },
    });
    const parsed = parseClaudeJsonOutput(out);
    expect(parsed.text).toBe('{"tool_calls":[],"content":"OK"}');
    expect(parsed.usage).toEqual({
      prompt: 692,
      completion: 9,
      cached: 100,
    });
  });

  test('parseClaudeJsonOutput handles multi-line stdout prefix', () => {
    const out = [
      'debug banner line',
      JSON.stringify({
        is_error: false,
        result: 'OK',
        usage: { input_tokens: 5, output_tokens: 2 },
      }),
    ].join('\n');
    expect(parseClaudeJsonOutput(out)).toEqual({
      text: 'OK',
      usage: { prompt: 5, completion: 2, cached: 0 },
    });
  });

  test('parseClaudeJsonOutput throws on is_error or malformed JSON', () => {
    expect(() =>
      parseClaudeJsonOutput(JSON.stringify({ is_error: true, result: 'upstream rejected' })),
    ).toThrow(/claude returned error: upstream rejected/);
    expect(() => parseClaudeJsonOutput('not json at all')).toThrow(/invalid JSON output/);
  });
});
