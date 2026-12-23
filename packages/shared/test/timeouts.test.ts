import { describe, expect, it } from 'vitest';
import { GITHUB_HTTP_TIMEOUT_MS, HTTP_PROBE_TIMEOUT_MS, THIRTY_DAYS_MS } from '../src/index.js';

describe('shared timeouts (#6358)', () => {
  it('defines canonical HTTP timeout and TTL constants', () => {
    expect(GITHUB_HTTP_TIMEOUT_MS).toBe(15_000);
    expect(HTTP_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(THIRTY_DAYS_MS).toBe(2_592_000_000);
  });
});
