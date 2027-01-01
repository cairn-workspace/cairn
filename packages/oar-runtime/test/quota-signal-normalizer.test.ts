import type { RawEvent } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import {
  createNativeOarQuotaTurnNormalizer,
  createQuotaSignalTurnNormalizer,
  isStandaloneQuotaNoticeText,
  MIN_QUOTA_SIGNAL_COOLDOWN_MS,
  normalizeQuotaSignal,
  parseResetsInDurationMs,
} from '../src/quota/quota-signal-normalizer.js';

const NOW = 1_750_000_000_000;

function makeFrame(
  type: string,
  events: readonly Record<string, unknown>[],
  seq: number,
  receivedAt = NOW,
): RawEvent {
  return {
    sessionId: 'native-1',
    agentPath: [],
    seq,
    receivedAt,
    kind: 'frame',
    body: { type, events: events as never, native: {} },
  };
}

describe('issue #8150 & #8956: single-source QuotaSignalNormalizer', () => {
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

  test('normalizes Antigravity 5-hour third-party usage limit with strict 3p isolation', () => {
    const raw =
      '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h26m51s.';
    expect(
      normalizeQuotaSignal({
        vendor: 'antigravity',
        model: 'custom-uncatalogued-alias',
        text: raw,
        now: NOW,
      }),
    ).toEqual({
      kind: 'rate_limited',
      vendor: 'antigravity',
      quotaGroup: '3p',
      resetsAtMs: NOW + (3 * 3600 + 26 * 60 + 51) * 1000,
      reason: raw,
    });
  });

  test('matches Individual and Third-party quota reached with strict 3p vs gemini isolation', () => {
    const individual =
      '\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1d2h30m.';
    expect(
      normalizeQuotaSignal({
        vendor: 'antigravity',
        model: 'claude-sonnet-5',
        text: individual,
        standalone: true,
        now: NOW,
      }),
    ).toEqual({
      kind: 'rate_limited',
      vendor: 'antigravity',
      quotaGroup: '3p',
      resetsAtMs: NOW + (26 * 3600 + 30 * 60) * 1000,
      reason: individual,
    });
    expect(
      normalizeQuotaSignal({
        vendor: 'antigravity',
        model: 'gemini-2.5-pro',
        text: individual,
        standalone: true,
        now: NOW,
      })?.quotaGroup,
    ).toBe('gemini');
    const explicit = normalizeQuotaSignal({
      vendor: 'antigravity',
      model: 'gemini-2.5-pro',
      text: 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 2h15m.',
      standalone: true,
      now: NOW,
    });
    expect(explicit?.quotaGroup).toBe('3p');
    expect(explicit?.resetsAtMs).toBe(NOW + (2 * 3600 + 15 * 60) * 1000);
  });

  test('guards standalone assistant prose that quotes or discusses a quota error', () => {
    const quoted =
      'The CLI printed: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h11m19s.';
    expect(isStandaloneQuotaNoticeText(quoted)).toBe(false);
    expect(isStandaloneQuotaNoticeText('"Third-party quota reached. Resets in 2h15m."')).toBe(
      false,
    );
    expect(
      isStandaloneQuotaNoticeText(
        'When handling 5-hour third-party usage limit reached errors, Cairn switches accounts.',
      ),
    ).toBe(false);
    expect(
      normalizeQuotaSignal({
        vendor: 'antigravity',
        model: 'claude-sonnet-5',
        text: quoted,
        standalone: true,
        now: NOW,
      }),
    ).toBeNull();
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
    expect(
      normalizer.processRecord({
        at: NOW + 100,
        kind: 'assistant',
        payload: { event: 'text_delta', text: warning },
      }),
    ).toBeNull();
    expect(
      normalizer.processRecord({
        at: NOW + 200,
        kind: 'assistant',
        payload: { event: 'text_delta', text: 'Normal assistant reply.' },
      })?.kind,
    ).toBe('assistant');
    expect(
      normalizer.processRecord({
        at: NOW + 300,
        kind: 'assistant',
        payload: {
          event: 'text_delta',
          text: 'The CLI says: Individual quota reached. Resets in 1h30m.',
        },
      })?.kind,
    ).toBe('assistant');
  });

  test('native OAR turn normalizer intercepts plain-text notices after tools and usage frames', () => {
    const normalizer = createNativeOarQuotaTurnNormalizer({
      vendor: 'antigravity',
      model: 'claude-sonnet-5',
      now: () => NOW,
    });
    const notice =
      '\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m.\n';
    const toolStart = makeFrame(
      'tool_call',
      [{ kind: 'tool_call_started', callId: 'c1', tool: 'read_file' }],
      1,
    );
    const toolEnd = makeFrame(
      'tool_call_update',
      [{ kind: 'tool_call_ended', callId: 'c1', result: 'ok' }],
      2,
    );
    const usage = makeFrame(
      'usage_update',
      [{ kind: 'usage', usage: { input: 10, output: 5 } }],
      3,
    );
    const text1 = makeFrame('agent_message_chunk', [{ kind: 'text_delta', text: notice }], 4);
    const textDup = makeFrame('agent_message_chunk', [{ kind: 'text_delta', text: notice }], 5);
    const end = makeFrame(
      'session/prompt',
      [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      6,
    );

    expect(normalizer.processRawEvent(toolStart)).toBe(toolStart);
    expect(normalizer.processRawEvent(toolEnd)).toBe(toolEnd);
    expect(normalizer.processRawEvent(usage)).toBe(usage);
    expect(normalizer.processRawEvent(text1)).toBeNull();
    expect(normalizer.processRawEvent(textDup)).toBeNull();

    const rewrittenEnd = normalizer.processRawEvent(end);
    expect(rewrittenEnd?.kind === 'frame' ? rewrittenEnd.body.events[0] : null).toMatchObject({
      kind: 'turn_ended',
      outcome: {
        kind: 'failed',
        failure: 'quota',
        quotaGroup: '3p',
        resetsAt: new Date(NOW + (2 * 3600 + 30 * 60) * 1000).toISOString(),
      },
    });
  });

  test('native OAR turn normalizer keeps quoted quota prose as completed assistant text', () => {
    const normalizer = createNativeOarQuotaTurnNormalizer({
      vendor: 'antigravity',
      model: 'claude-sonnet-5',
      now: () => NOW,
    });
    const text = makeFrame(
      'agent_message_chunk',
      [{ kind: 'text_delta', text: 'The CLI printed: Individual quota reached. Resets in 2h30m.' }],
      1,
    );
    const end = makeFrame(
      'session/prompt',
      [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      2,
    );
    expect(normalizer.processRawEvent(text)).toBe(text);
    const endOut = normalizer.processRawEvent(end);
    expect(endOut?.kind === 'frame' ? endOut.body.events[0] : null).toEqual({
      kind: 'turn_ended',
      outcome: { kind: 'completed' },
    });
  });

  test('normalizes Doubao monthly and 7-day free allowance notices and ignores quota discussion prose', () => {
    const dec15 = Date.UTC(2026, 11, 15, 2, 0, 0);
    const monthlyNotice =
      '本月额度已用完。升级到标准套餐畅享更多额度。[升级正式订阅](https://www.doubao.com/member/subscription?from=cli)';
    expect(isStandaloneQuotaNoticeText(monthlyNotice)).toBe(true);
    const monthlySignal = normalizeQuotaSignal({
      vendor: 'doubao',
      model: 'person-deepseek-v4-1-flash-261017',
      text: monthlyNotice,
      standalone: true,
      now: dec15,
    });
    expect(monthlySignal).toMatchObject({
      kind: 'rate_limited',
      vendor: 'doubao',
      quotaGroup: 'default',
      resetsAtMs: Date.UTC(2026, 11, 31, 16, 0, 0),
    });

    const dec1 = Date.UTC(2026, 11, 1, 2, 0, 0);
    const freeNotice = '近 7 天免费额度已用完，预计12月5日 04:20 恢复';
    expect(isStandaloneQuotaNoticeText(freeNotice)).toBe(true);
    const freeSignal = normalizeQuotaSignal({
      vendor: 'doubao',
      model: 'person-deepseek-v4-1-flash-261017',
      text: freeNotice,
      standalone: true,
      now: dec1,
    });
    expect(freeSignal).toMatchObject({
      kind: 'rate_limited',
      vendor: 'doubao',
      quotaGroup: 'default',
      resetsAtMs: Date.UTC(2026, 11, 4, 20, 20, 0),
    });

    expect(isStandaloneQuotaNoticeText('当本月额度已用完时，系统应当切换账号。')).toBe(false);
    expect(isStandaloneQuotaNoticeText('“本月额度已用完。升级到标准套餐畅享更多额度。”')).toBe(
      false,
    );
    expect(isStandaloneQuotaNoticeText('本月额度已用完是一个常见状态，说明订阅额度耗尽。')).toBe(
      false,
    );
    expect(
      isStandaloneQuotaNoticeText(
        '关于近 7 天免费额度已用完，预计12月5日 04:20 恢复 这条提示，我们可以这样处理。',
      ),
    ).toBe(false);
  });

  test('native OAR turn normalizer converts ACP rate_limited error frame into failed quota turn_ended', () => {
    const dec15 = Date.UTC(2026, 11, 15, 2, 0, 0);
    const monthlyNotice =
      '本月额度已用完。升级到标准套餐畅享更多额度。[升级正式订阅](https://www.doubao.com/member/subscription?from=cli)';
    const acpNormalizer = createQuotaSignalTurnNormalizer({
      vendor: 'doubao',
      model: 'person-deepseek-v4-1-flash-261017',
      now: () => dec15,
    });
    const errorPart = acpNormalizer.processRecord({
      at: dec15,
      kind: 'assistant',
      payload: { event: 'text_delta', text: monthlyNotice },
    });
    expect(errorPart?.kind).toBe('error');

    const nativeNormalizer = createNativeOarQuotaTurnNormalizer({
      vendor: 'doubao',
      model: 'person-deepseek-v4-1-flash-261017',
      now: () => dec15,
    });
    const acpErrorFrame: RawEvent = {
      seq: 1,
      sessionId: 'sess-doubao',
      agentPath: [],
      receivedAt: dec15,
      kind: 'frame',
      body: {
        type: 'acp/record',
        native: errorPart,
        events: [],
      },
    };
    const endFrame = makeFrame(
      'acp/record',
      [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      2,
    );
    nativeNormalizer.processRawEvent(acpErrorFrame);
    const rewritten = nativeNormalizer.processRawEvent(endFrame);
    expect(rewritten?.kind === 'frame' ? rewritten.body.events[0] : null).toMatchObject({
      kind: 'turn_ended',
      outcome: {
        kind: 'failed',
        failure: 'quota',
        reason: monthlyNotice,
        resetsAt: new Date(Date.UTC(2026, 11, 31, 16, 0, 0)).toISOString(),
      },
    });
  });
});
