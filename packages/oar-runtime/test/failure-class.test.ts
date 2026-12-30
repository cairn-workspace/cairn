import { describe, expect, test } from 'vitest';
import { classifyOarFailureClass } from '../src/engine/stream-mapper.js';

describe('classifyOarFailureClass', () => {
  test('preserves concrete FailureClass verbatim', () => {
    expect(classifyOarFailureClass({ failure: 'quota', reason: '401 unauthorized' })).toBe('quota');
    expect(classifyOarFailureClass({ failure: 'billing', reason: 'anything' })).toBe('billing');
    expect(classifyOarFailureClass({ failure: 'output_schema' })).toBe('output_schema');
  });

  test('refines missing or unknown failure from structured reason text', () => {
    expect(
      classifyOarFailureClass({
        failure: 'unknown',
        reason: "Invalid params: Invalid value 'swe-2-1' for config option 'model'",
      }),
    ).toBe('model_unavailable');
    expect(classifyOarFailureClass({ reason: '402 payment required: credit balance low' })).toBe(
      'billing',
    );
    expect(classifyOarFailureClass({ reason: 'synthetic usage limit reached' })).toBe('quota');
    expect(classifyOarFailureClass({ reason: '429 too many requests, retry-after 30s' })).toBe(
      'rate_limited',
    );
    expect(classifyOarFailureClass({ reason: '401 unauthorized invalid api key' })).toBe('auth');
    expect(classifyOarFailureClass({ reason: 'maximum context length exceeded' })).toBe(
      'input_too_large',
    );
    expect(classifyOarFailureClass({ reason: 'Invalid params: -32602' })).toBe('invalid_request');
    expect(classifyOarFailureClass({ reason: '503 service unavailable overloaded' })).toBe(
      'overloaded',
    );
    expect(classifyOarFailureClass({ reason: 'fetch failed ECONNREFUSED' })).toBe('provider');
    expect(classifyOarFailureClass({ reason: 'spawn /bin/pi ENOENT' })).toBe('runtime_exited');
  });

  test('falls back to event/code taxonomy when reason is generic', () => {
    expect(classifyOarFailureClass({ code: 'runtime_exit', reason: 'abrupt close' })).toBe(
      'runtime_exited',
    );
    expect(classifyOarFailureClass({ event: 'exited', code: 1 })).toBe('runtime_exited');
    expect(classifyOarFailureClass({ event: 'opening_timeout' })).toBe('runtime_exited');
    expect(classifyOarFailureClass({ event: 'runner_refused', reason: 'blocked' })).toBe(
      'invalid_request',
    );
    expect(classifyOarFailureClass({ reason: 'unclassified' })).toBe('unknown');
  });
});
