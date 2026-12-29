import { describe, expect, test } from 'vitest';
import {
  createQuotaSignalTurnNormalizer,
  MIN_QUOTA_SIGNAL_COOLDOWN_MS,
  normalizeQuotaSignal,
  parseResetsInDurationMs,
} from '../src/quota/quota-signal-normalizer.js';

const NOW = 1_750_000_000_000;

describe('issue #8150: single-source QuotaSignalNormalizer', () => {
  test('parses Resets-in duration variants cleanly', () => {
    expect(parseResetsInDurationMs('Resets in 3h26m51s.')).toBe((3 * 3600 + 26 * 60 + 51) * 1000);
    expect(parseResetsInDurationMs('Resets in 12h11m55s')).toBe((12 * 3600 + 11 * 60 + 55) * 1000);
    expect(parseResetsInDurationMs('Resets in 45m10s')).toBe((45 * 60 + 10) * 1000);
    expect(parseResetsInDurationMs(['Resets', 'in 50s'].join(' '))).toBe(50 * 1000);
    expect(parseResetsInDurationMs('Resets in 1d2h30m')).toBe(
      (24 * 3600 + 2 * 3600 + 30 * 60) * 1000,
    );
    expect(parseResetsInDurationMs('Resets in 2d 4h 15m 5s')).toBe(
      (2 * 86400 + 4 * 3600 + 15 * 60 + 5) * 1000,
    );
  });

  test('normalizes Antigravity ACP 5-hour third-party usage limit with strict 3p isolation even on ambiguous model alias', () => {
    const raw =
      '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h26m51s.';
    const signal = normalizeQuotaSignal({
      vendor: 'antigravity',
      model: 'custom-uncatalogued-alias',
      text: raw,
      now: NOW,
    });
    expect(signal).toEqual({
      kind: 'rate_limited',
      vendor: 'antigravity',
      quotaGroup: '3p',
      resetsAtMs: NOW + (3 * 3600 + 26 * 60 + 51) * 1000,
      reason: raw,
    });
  });

  test('applies bounded 60s minimum cooldown on missing or already-elapsed resetsAt', () => {
    const elapsedIso = new Date(NOW - 5_000).toISOString();
    const fromElapsed = normalizeQuotaSignal({
      vendor: 'antigravity',
      model: 'claude-sonnet-4-6',
      text: `5-hour third-party usage limit reached. Resets at ${elapsedIso}`,
      now: NOW,
    });
    expect(fromElapsed?.resetsAtMs).toBe(NOW + MIN_QUOTA_SIGNAL_COOLDOWN_MS);
    expect(fromElapsed?.quotaGroup).toBe('3p');

    const fromZero = normalizeQuotaSignal({
      vendor: 'claude',
      status: 429,
      text: ['Too many requests. Resets', 'in 0s.'].join(' '),
      now: NOW,
    });
    expect(fromZero?.resetsAtMs).toBe(NOW + MIN_QUOTA_SIGNAL_COOLDOWN_MS);
  });

  test('suppresses raw warning bubbles and deduplicates repeated warning chunks in one turn', () => {
    const normalizer = createQuotaSignalTurnNormalizer({
      vendor: 'antigravity',
      model: 'claude-sonnet-4-6',
      now: () => NOW,
    });
    const warning =
      '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h26m51s.';

    const first = normalizer.processRecord({
      at: NOW,
      kind: 'assistant',
      payload: { event: 'text_delta', text: warning },
    });
    expect(first?.kind).toBe('error');
    expect(first?.payload).toMatchObject({
      event: 'rate_limited',
      failure: 'rate_limited',
      vendor: 'antigravity',
      quotaGroup: '3p',
      resetsAt: NOW + (3 * 3600 + 26 * 60 + 51) * 1000,
    });

    const duplicate = normalizer.processRecord({
      at: NOW + 100,
      kind: 'assistant',
      payload: { event: 'text_delta', text: warning },
    });
    expect(duplicate).toBeNull();

    const normalText = normalizer.processRecord({
      at: NOW + 200,
      kind: 'assistant',
      payload: { event: 'text_delta', text: 'Normal assistant reply.' },
    });
    expect(normalText?.kind).toBe('assistant');
  });
});
