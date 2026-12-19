import { describe, expect, test } from 'vitest';
import { StreamTurnTracker } from '../src/coordinator/chief-message-rows.js';
import type { GroupedRow } from '../src/coordinator/thread-activity.js';

type Item = GroupedRow['item'];
const rows = (items: Item[]) => items.map((item, i) => ({ item, i }));
const user = (id: string): Item => ({ kind: 'user', id, text: id, markdown: id }) as Item;
const robot = (id: string): Item => ({ kind: 'robot', id, markdown: id, seconds: '' }) as Item;
const streaming: Item = { kind: 'streaming', label: '处理中…' } as Item;

describe('reply keys across a steer', () => {
  test('the live row keeps its key when the owner steers mid-turn, and the reply that replaces it takes the same key', () => {
    const tracker = new StreamTurnTracker();
    const live = tracker.keys(rows([user('u1'), robot('a1'), streaming]));
    const steered = tracker.keys(rows([user('u1'), robot('a1'), user('u2'), streaming]));
    expect(steered.at(-1)).toBe(live.at(-1));
    const landed = tracker.keys(rows([user('u1'), robot('a1'), user('u2'), robot('a2')]));
    expect(landed.at(-1)).toBe(live.at(-1));
  });

  test('a message sent while nothing is running starts a new turn', () => {
    const tracker = new StreamTurnTracker();
    const first = tracker.keys(rows([user('u1'), robot('a1')]));
    const second = tracker.keys(rows([user('u1'), robot('a1'), user('u2'), streaming]));
    expect(second.at(-1)).not.toBe(first.at(-1));
    expect(second.at(-1)).toBe('u2:reply-0');
  });
});
