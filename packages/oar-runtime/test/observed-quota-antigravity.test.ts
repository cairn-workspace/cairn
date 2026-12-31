import type { Frame, RawEvent } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { extractObservedAccountQuota } from '../src/quota/observed-quota.js';

function agyFrame(
  type: string,
  native: Record<string, unknown> | null,
  extra?: { receivedAt?: number; events?: Frame['body']['events'] },
): RawEvent {
  return {
    sessionId: 'agy-1',
    agentPath: [],
    seq: 1,
    receivedAt: extra?.receivedAt ?? Date.parse('2026-12-26T12:24:14.000Z'),
    kind: 'frame',
    body: {
      type,
      native: native ?? undefined,
      events: extra?.events ?? [],
    },
  };
}

describe('extractObservedAccountQuota (antigravity)', () => {
  test('parses grouped buckets with remainingFraction, resetsAt, and never rounds positive remaining to 100%', () => {
    const resetIso = '2026-12-29T18:35:33.000Z';
    const record = agyFrame('usage_update', {
      quota: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remainingFraction: 0.72,
                resetsAt: resetIso,
              },
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.0004,
                reset_time: resetIso,
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remainingFraction: 0.4,
                resetsAt: resetIso,
              },
            ],
          },
        ],
      },
    });

    const observed = extractObservedAccountQuota('antigravity', record);
    expect(observed).toEqual({
      vendor: 'antigravity',
      rateLimited: false,
      windows: [
        {
          id: 'gemini-5h',
          name: 'Gemini Models · Five Hour Limit',
          durationMs: 5 * 3_600_000,
          scope: { kind: 'models', name: 'Gemini Models' },
          usedPercent: 28,
          resetsAt: resetIso,
        },
        {
          id: 'gemini-weekly',
          name: 'Gemini Models · Weekly Limit',
          durationMs: 7 * 24 * 3_600_000,
          scope: { kind: 'models', name: 'Gemini Models' },
          usedPercent: 99.9,
          resetsAt: resetIso,
        },
        {
          id: '3p-5h',
          name: 'Claude and GPT models · Five Hour Limit',
          durationMs: 5 * 3_600_000,
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 60,
          resetsAt: resetIso,
        },
      ],
    });
  });

  test('parses per-model bucket exhaustion without marking the whole account rateLimited', () => {
    const resetIso = '2026-12-28T06:00:00.000Z';
    const record = agyFrame('quota_update', {
      modelQuotas: [
        {
          model: 'claude-sonnet-5-5',
          window: '5h',
          remainingFraction: 0,
          resetsAt: resetIso,
        },
      ],
    });

    const observed = extractObservedAccountQuota('antigravity', record);
    expect(observed).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: '3p-5h',
          name: 'Claude and GPT models · 5h Limit',
          durationMs: 5 * 3_600_000,
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: resetIso,
        },
      ],
    });
  });

  test('parses standalone Antigravity quota exhaustion notices and ignores quoted text', () => {
    const at = Date.parse('2026-12-26T12:24:14.000Z');
    const geminiNotice = agyFrame('agent_message_chunk', null, {
      receivedAt: at,
      events: [
        {
          kind: 'text_delta',
          text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h11m19s.\n',
        },
      ],
    });
    expect(extractObservedAccountQuota('antigravity', geminiNotice)).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: 'gemini-quota',
          name: 'Gemini Models · Quota',
          scope: { kind: 'models', name: 'Gemini Models' },
          usedPercent: 100,
          resetsAt: '2026-12-29T18:35:33.000Z',
        },
      ],
    });

    const thirdPartyNotice = agyFrame('agent_message_chunk', null, {
      receivedAt: at,
      events: [
        {
          kind: 'text_delta',
          text: '\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 2h30m.\n',
        },
      ],
    });
    expect(extractObservedAccountQuota('antigravity', thirdPartyNotice)).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: '3p-quota',
          name: 'Claude and GPT models · Quota',
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: '2026-12-26T14:54:14.000Z',
        },
      ],
    });

    const quoted = agyFrame('agent_message_chunk', null, {
      receivedAt: at,
      events: [
        {
          kind: 'text_delta',
          text: 'The CLI says: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h11m19s.',
        },
      ],
    });
    expect(extractObservedAccountQuota('antigravity', quoted)).toBeNull();
  });

  test('parses Antigravity RPC error frames carrying a quota countdown', () => {
    const at = Date.parse('2026-12-26T12:24:14.000Z');
    const errFrame = agyFrame(
      'session/prompt/error',
      {
        code: -32603,
        message:
          'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 1h0m0s.',
      },
      { receivedAt: at },
    );

    expect(extractObservedAccountQuota('antigravity', errFrame)).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: '3p-quota',
          name: 'Claude and GPT models · Quota',
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: '2026-12-26T13:24:14.000Z',
        },
      ],
    });
  });

  test('marks rateLimited only when every reported group is exhausted and no AI credits remain', () => {
    const resetIso = '2026-12-29T18:35:33.000Z';
    const record = agyFrame('usage_update', {
      remainingCredits: 0,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit',
              window: '5h',
              remainingFraction: 0,
              resetsAt: resetIso,
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-5h',
              name: 'Five Hour Limit',
              window: '5h',
              remainingFraction: 0,
              resetsAt: resetIso,
            },
          ],
        },
      ],
    });

    const observed = extractObservedAccountQuota('antigravity', record);
    expect(observed?.rateLimited).toBe(true);
    expect(observed?.windows).toHaveLength(2);
  });

  test('isolates Individual quota reached on 3p models to 3p-quota and matches 5-hour third-party day countdowns', () => {
    const at = Date.parse('2026-12-26T12:24:14.000Z');
    const individualOnSonnet = agyFrame('agent_message_chunk', null, {
      receivedAt: at,
      events: [
        {
          kind: 'text_delta',
          text: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1d2h30m.',
        },
      ],
    });
    expect(
      extractObservedAccountQuota('antigravity', individualOnSonnet, {
        model: 'claude-sonnet-5',
      }),
    ).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: '3p-quota',
          name: 'Claude and GPT models · Quota',
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: '2026-12-27T14:54:14.000Z',
        },
      ],
    });

    const fiveHourNotice = agyFrame('agent_message_chunk', null, {
      receivedAt: at,
      events: [
        {
          kind: 'text_delta',
          text: '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h26m51s.',
        },
      ],
    });
    expect(extractObservedAccountQuota('antigravity', fiveHourNotice)).toEqual({
      vendor: 'antigravity',
      windows: [
        {
          id: '3p-quota',
          name: 'Claude and GPT models · Quota',
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: '2026-12-26T15:51:05.000Z',
        },
      ],
    });
  });
});
