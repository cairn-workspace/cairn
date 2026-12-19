import { formatOwnBrowserSetup } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import { CHIEF_ROW_CLASS } from '../src/coordinator/chief-row-kinds.js';

const NOW = 1_758_000_000_000;

function browserCall(id: string, text: string, isError: boolean, at: number): MessageRow {
  return {
    id,
    role: 'assistant',
    content: {
      kind: 'toolcall',
      call: {
        id: `c-${id}`,
        name: 'user_computer_browser',
        arguments: { commands: 'goto https://example.com' },
        startedAt: at,
        endedAt: at + 1_000,
        isError,
        result: [{ type: 'text', text }],
      },
    },
    createdAt: at,
  } as MessageRow;
}

const setupError = (setup: Parameters<typeof formatOwnBrowserSetup>[0]) =>
  `computer error: ${formatOwnBrowserSetup(setup)} (the action did not run)`;

const user: MessageRow = {
  id: 'u1',
  role: 'user',
  content: '用我 MacBook 上的 Chrome 打开 example.com',
  createdAt: NOW,
} as MessageRow;

describe("connecting the user's own Chrome", () => {
  test('an unconnected Chrome shows one setup card, not a tool row', () => {
    const stream = mapChiefStream([
      user,
      browserCall('b1', setupError({ state: 'not-connected' }), true, NOW + 1),
    ]);
    expect(stream.map((item) => item.kind)).toEqual(['user', 'own-browser-setup']);
    expect(stream[1]).toMatchObject({ setup: { state: 'not-connected' } });
    expect(CHIEF_ROW_CLASS['own-browser-setup']).toBe('card');
  });

  test('a pairing card carries the six-digit code and replaces the earlier card', () => {
    const stream = mapChiefStream([
      user,
      browserCall('b1', setupError({ state: 'not-connected' }), true, NOW + 1),
      browserCall('b2', setupError({ state: 'pairing', code: '482 913' }), true, NOW + 2),
    ]);
    const cards = stream.filter((item) => item.kind === 'own-browser-setup');
    expect(cards).toEqual([
      { kind: 'own-browser-setup', id: 'b2', setup: { state: 'pairing', code: '482 913' } },
    ]);
  });

  test('the card goes away once a later call reaches Chrome', () => {
    const stream = mapChiefStream([
      user,
      browserCall('b1', setupError({ state: 'paused' }), true, NOW + 1),
      browserCall('b2', '✓ goto https://example.com', false, NOW + 2),
    ]);
    expect(stream.map((item) => item.kind)).toEqual(['user']);
  });
});
