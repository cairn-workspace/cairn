import { describe, expect, it } from 'vitest';
import {
  classifyOarSessionError,
  isTransientConnectionError,
  verifierDisallowedToolsForRuntime,
} from '../src/engine/adapter-helpers.js';
import { buildInterruptDeliverOptions, mergeDeliveredInputs } from '../src/engine/cut-in.js';

describe('adapter-helpers', () => {
  it('classifies transient connection errors and merges delivered inputs', () => {
    expect(isTransientConnectionError(new Error('ECONNRESET while reading'))).toBe(true);
    expect(isTransientConnectionError(new Error('invalid argument'))).toBe(false);
    expect(classifyOarSessionError(new Error('session closed')).code).toBe('unknown');
    const merged = mergeDeliveredInputs([
      { inputId: 'i1', input: 'a' },
      { inputId: 'i2', input: 'b' },
    ]);
    expect(merged.input).toBe('a\n\nb');
    const opts = buildInterruptDeliverOptions({ maxWaitMs: 1200 });
    expect(opts.maxWaitMs).toBe(1200);
    expect(verifierDisallowedToolsForRuntime('claude').disallowedTools).toContain('Write');
  });
});
