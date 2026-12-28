import { describe, expect, it } from 'vitest';
import {
  computeFeedbackFingerprint,
  feedbackVariantKey,
  normalizeForFeedbackFingerprint,
} from '../src/feedback.js';

describe('feedback fingerprint normalization', () => {
  it('keeps platform and architecture variant keys stable across formatting noise', () => {
    expect(feedbackVariantKey({ platform: 'Windows 11', arch: 'x64' })).toBe('windows-11-x64');
    expect(feedbackVariantKey({ platform: '!!Mac OS!!', arch: 'ARM64' })).toBe('mac-os-arm64');
    expect(feedbackVariantKey({ platform: '---', arch: '' })).toBe('unknown-unknown');
    expect(feedbackVariantKey(null)).toBe('unknown-unknown');
    expect(feedbackVariantKey({ platform: 42, arch: undefined })).toBe('unknown-unknown');
  });

  it('strips long leading and trailing hyphens in linear time without polynomial backtracking', () => {
    const adversarial = ['-'.repeat(60000), '-a'.repeat(60000), '!-'.repeat(60000)];
    for (const input of adversarial) {
      const t0 = performance.now();
      const key = feedbackVariantKey({ platform: input, arch: input });
      normalizeForFeedbackFingerprint(input);
      const elapsed = performance.now() - t0;
      expect(key.length).toBeGreaterThan(0);
      expect(key.length).toBeLessThanOrEqual(49);
      expect(elapsed).toBeLessThan(500);
    }
  });

  it('produces stable fp_ fingerprints ignoring timestamps, UUIDs and numbers', async () => {
    const a = await computeFeedbackFingerprint({
      message:
        '2026-12-28 MCP failed at C:\\Users\\alice\\app.ts:12 for 550e8400-e29b-41d4-a716-446655440000',
      errorSummary: 'HELPER_UNAVAILABLE',
    });
    const b = await computeFeedbackFingerprint({
      message:
        '2026-12-29 MCP failed at C:\\Users\\bob\\app.ts:99 for 11111111-2222-3333-4444-555555555555',
      errorSummary: 'HELPER_UNAVAILABLE',
    });
    expect(a).toMatch(/^fp_[0-9a-f]{16}$/);
    expect(a).toBe(b);
  });
});
