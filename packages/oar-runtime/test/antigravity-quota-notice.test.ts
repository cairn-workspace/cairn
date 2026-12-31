import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';

const oarDist = join(import.meta.dirname, '../node_modules/@botiverse/oar/dist');
const { antigravityQuotaError, antigravityQuotaNotice } = (await import(
  pathToFileURL(join(oarDist, 'runtimes/antigravity/quota.js')).href
)) as {
  antigravityQuotaError(error: unknown, receivedAt?: number): unknown;
  antigravityQuotaNotice(response: object, records: () => Iterable<object>): unknown;
};

const AT = Date.parse('2026-12-26T12:24:14.000Z');
const NOTICES = {
  gemini:
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h11m19s.',
  '3p': 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 78h11m19s.',
  '5h-3p':
    '5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 78h11m19s.',
};

function answered(text: string, extra: object[] = []) {
  const frame = (type: string, events: object[]) => ({
    kind: 'frame',
    receivedAt: AT,
    body: { type, events },
  });
  return () => [
    frame('session/prompt', []),
    frame('agent_message_chunk', [{ kind: 'text_delta', text }]),
    ...extra,
  ];
}

test.each(Object.entries(NOTICES))(
  'the used-up notice of the %s models ends the turn as a quota failure with its reset time',
  (_group, notice) => {
    const outcome = { kind: 'failed', failure: 'quota', resetsAt: '2026-12-29T18:35:33.000Z' };
    expect(
      antigravityQuotaNotice({ stopReason: 'end_turn' }, answered(`\n\u26a0 ${notice}\n`)),
    ).toMatchObject(outcome);
    expect(antigravityQuotaNotice({ stopReason: 'end_turn' }, answered(notice))).toMatchObject(
      outcome,
    );
    expect(
      antigravityQuotaError(Object.assign(new Error(notice), { code: -32603 }), AT),
    ).toMatchObject(outcome);
  },
);

test('matches day-unit countdown and usage_update frames in the same turn', () => {
  const notice =
    '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1d2h30m.';
  const frame = (type: string, events: object[]) => ({
    kind: 'frame',
    receivedAt: AT,
    body: { type, events },
  });
  expect(
    antigravityQuotaNotice(
      { stopReason: 'end_turn', usage: { input: 10, output: 2 } },
      answered(notice, [frame('usage_update', [])]),
    ),
  ).toMatchObject({
    kind: 'failed',
    failure: 'quota',
    resetsAt: '2026-12-27T14:54:14.000Z',
  });
});

test.each(Object.values(NOTICES))('a model that quotes the notice is still an answer', (notice) => {
  expect(
    antigravityQuotaNotice({ stopReason: 'end_turn' }, answered(`The CLI says: ${notice}`)),
  ).toBeNull();
});
