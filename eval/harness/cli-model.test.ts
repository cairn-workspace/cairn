import { describe, expect, test } from 'vitest';
import {
  DEFAULT_DOUBAO_EVAL_EFFORT,
  isClaudeModelSpec,
  isCodebuddyModelSpec,
  isDoubaoModelSpec,
  isFreeFallbackCliModelSpec,
  isOpenCodeModelSpec,
  parseClaudeJsonOutput,
  parseCodebuddyOutput,
  parseDoubaoJsonOutput,
  parseOpenCodeJsonOutput,
  resolveCodebuddyBin,
  resolveDoubaoBin,
  resolveDoubaoEffort,
  resolveOpenCodeBin,
} from './cli-model.js';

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

  test('isDoubaoModelSpec recognizes doubao/<model> specs only', () => {
    expect(isDoubaoModelSpec('doubao/person-deepseek-v4-1-flash-261017')).toBe(true);
    expect(isDoubaoModelSpec('doubao/doubao-seed-2')).toBe(true);
    expect(isDoubaoModelSpec('doubao/')).toBe(false);
    expect(isDoubaoModelSpec('claude/haiku')).toBe(false);
    expect(isDoubaoModelSpec('opencode/deepseek-v4.1-flash-free')).toBe(false);
  });

  test('resolveDoubaoBin respects OAR_DOUBAO_BIN then DOUBAO_BIN', () => {
    const prevOar = process.env.OAR_DOUBAO_BIN;
    const prevBin = process.env.DOUBAO_BIN;
    try {
      process.env.OAR_DOUBAO_BIN = '/custom/oar-doubao';
      process.env.DOUBAO_BIN = '/custom/doubao';
      expect(resolveDoubaoBin()).toBe('/custom/oar-doubao');
      delete process.env.OAR_DOUBAO_BIN;
      expect(resolveDoubaoBin()).toBe('/custom/doubao');
    } finally {
      if (prevOar === undefined) delete process.env.OAR_DOUBAO_BIN;
      else process.env.OAR_DOUBAO_BIN = prevOar;
      if (prevBin === undefined) delete process.env.DOUBAO_BIN;
      else process.env.DOUBAO_BIN = prevBin;
    }
  });

  test('parseDoubaoJsonOutput extracts result amidst [cli-chat] noise lines', () => {
    const out = [
      '[cli-chat] {"level":"info","eventName":"cli_task_started","meta":{"request_id":"r1"}}',
      '[cli-chat] {"level":"info","eventName":"im_stream_closed","meta":{"has_error":false}}',
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: '38461950271334914',
        result: { type: 'text', content: '{"ok":true}' },
        tool_calls: [],
      }),
      '[cli-chat] {"level":"info","eventName":"cli_task_finished","meta":{"code":"ok"}}',
    ].join('\n');
    expect(parseDoubaoJsonOutput(out)).toEqual({
      text: '{"ok":true}',
      usage: { prompt: 0, completion: 0, cached: 0 },
    });
  });

  test('parseDoubaoJsonOutput handles direct string result shape', () => {
    const out = JSON.stringify({
      type: 'result',
      is_error: false,
      result: 'plain string reply',
    });
    expect(parseDoubaoJsonOutput(out)).toEqual({
      text: 'plain string reply',
      usage: { prompt: 0, completion: 0, cached: 0 },
    });
  });

  test('parseDoubaoJsonOutput throws on is_error, missing result, or empty output', () => {
    expect(() =>
      parseDoubaoJsonOutput(
        JSON.stringify({ type: 'result', is_error: true, result: 'rate limit hit' }),
      ),
    ).toThrow(/doubao returned error: rate limit hit/);
    expect(() =>
      parseDoubaoJsonOutput(
        JSON.stringify({
          type: 'result',
          is_error: true,
          result: { type: 'text', content: 'sandbox denied' },
        }),
      ),
    ).toThrow(/doubao returned error: sandbox denied/);
    expect(() =>
      parseDoubaoJsonOutput(JSON.stringify({ type: 'result', is_error: true, error: 'boom' })),
    ).toThrow(/doubao returned error: boom/);
    expect(() => parseDoubaoJsonOutput('{"level":"info","eventName":"only_log"}')).toThrow(
      /invalid JSON output/,
    );
    expect(() => parseDoubaoJsonOutput('')).toThrow(/invalid JSON output/);
  });

  test('resolveDoubaoEffort defaults to medium, respects env/explicit, and omits on default', () => {
    const prev = process.env.CAIRN_EVAL_DOUBAO_EFFORT;
    try {
      delete process.env.CAIRN_EVAL_DOUBAO_EFFORT;
      expect(DEFAULT_DOUBAO_EVAL_EFFORT).toBe('medium');
      expect(resolveDoubaoEffort()).toBe('medium');
      expect(resolveDoubaoEffort('low')).toBe('low');
      expect(resolveDoubaoEffort('default')).toBeUndefined();
      expect(resolveDoubaoEffort('')).toBeUndefined();
      process.env.CAIRN_EVAL_DOUBAO_EFFORT = 'high';
      expect(resolveDoubaoEffort()).toBe('high');
    } finally {
      if (prev === undefined) delete process.env.CAIRN_EVAL_DOUBAO_EFFORT;
      else process.env.CAIRN_EVAL_DOUBAO_EFFORT = prev;
    }
  });

  test('isCodebuddyModelSpec, isOpenCodeModelSpec, and isFreeFallbackCliModelSpec classify free vs paid models', () => {
    expect(isCodebuddyModelSpec('codebuddy/hy4flash-free')).toBe(true);
    expect(isCodebuddyModelSpec('codebuddy/')).toBe(false);
    expect(isCodebuddyModelSpec('opencode/iceman-free')).toBe(false);

    expect(isOpenCodeModelSpec('opencode/iceman-free')).toBe(true);
    expect(isOpenCodeModelSpec('opencode/')).toBe(false);
    expect(isOpenCodeModelSpec('codebuddy/hy4flash-free')).toBe(false);

    expect(isFreeFallbackCliModelSpec('codebuddy/hy4flash-free')).toBe(true);
    expect(isFreeFallbackCliModelSpec('opencode/iceman-free')).toBe(true);
    expect(isFreeFallbackCliModelSpec('codebuddy/hy4.1-flash-paid')).toBe(false);
    expect(isFreeFallbackCliModelSpec('codebuddy/hy4flash-free-paid')).toBe(false);
    expect(isFreeFallbackCliModelSpec('opencode/pro-model')).toBe(false);
    expect(isFreeFallbackCliModelSpec('gpt-5-mini')).toBe(false);
    expect(isFreeFallbackCliModelSpec('claude/haiku')).toBe(false);
  });

  test('resolveCodebuddyBin and resolveOpenCodeBin respect env overrides', () => {
    const prevOarCb = process.env.OAR_CODEBUDDY_BIN;
    const prevCb = process.env.CODEBUDDY_BIN;
    const prevOarOc = process.env.OAR_OPENCODE_BIN;
    const prevOc = process.env.OPENCODE_BIN;
    try {
      process.env.OAR_CODEBUDDY_BIN = '/custom/oar-codebuddy';
      process.env.CODEBUDDY_BIN = '/custom/codebuddy';
      expect(resolveCodebuddyBin()).toBe('/custom/oar-codebuddy');
      delete process.env.OAR_CODEBUDDY_BIN;
      expect(resolveCodebuddyBin()).toBe('/custom/codebuddy');

      process.env.OAR_OPENCODE_BIN = '/custom/oar-opencode';
      process.env.OPENCODE_BIN = '/custom/opencode';
      expect(resolveOpenCodeBin()).toBe('/custom/oar-opencode');
      delete process.env.OAR_OPENCODE_BIN;
      expect(resolveOpenCodeBin()).toBe('/custom/opencode');
    } finally {
      if (prevOarCb === undefined) delete process.env.OAR_CODEBUDDY_BIN;
      else process.env.OAR_CODEBUDDY_BIN = prevOarCb;
      if (prevCb === undefined) delete process.env.CODEBUDDY_BIN;
      else process.env.CODEBUDDY_BIN = prevCb;
      if (prevOarOc === undefined) delete process.env.OAR_OPENCODE_BIN;
      else process.env.OAR_OPENCODE_BIN = prevOarOc;
      if (prevOc === undefined) delete process.env.OPENCODE_BIN;
      else process.env.OPENCODE_BIN = prevOc;
    }
  });

  test('parseCodebuddyOutput handles JSON results, plain text, and errors', () => {
    expect(
      parseCodebuddyOutput(
        JSON.stringify({
          is_error: false,
          result: 'PONG',
          usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3 },
        }),
      ),
    ).toEqual({
      text: 'PONG',
      usage: { prompt: 13, completion: 2, cached: 3 },
    });
    expect(parseCodebuddyOutput('PONG\n')).toEqual({
      text: 'PONG',
      usage: { prompt: 0, completion: 0, cached: 0 },
    });
    expect(() =>
      parseCodebuddyOutput(JSON.stringify({ is_error: true, result: 'quota exceeded' })),
    ).toThrow(/codebuddy returned error: quota exceeded/);
    expect(() => parseCodebuddyOutput('   ')).toThrow(/empty output/);
  });

  test('parseOpenCodeJsonOutput extracts text events, usage, and plain-text fallback', () => {
    const ndjson = [
      JSON.stringify({ type: 'text', part: { text: 'PO' } }),
      JSON.stringify({ type: 'text', part: { text: 'NG' } }),
      JSON.stringify({
        type: 'step_finish',
        part: { tokens: { input: 20, output: 4, cache: { read: 5 } } },
      }),
    ].join('\n');
    expect(parseOpenCodeJsonOutput(ndjson)).toEqual({
      text: 'PONG',
      usage: { prompt: 20, completion: 4, cached: 5 },
    });
    expect(parseOpenCodeJsonOutput('PONG\n')).toEqual({
      text: 'PONG',
      usage: { prompt: 0, completion: 0, cached: 0 },
    });
    expect(() => parseOpenCodeJsonOutput('')).toThrow(/empty output/);
  });
});
