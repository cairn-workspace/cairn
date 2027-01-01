import { describe, expect, test } from 'vitest';
import type { StreamRecord } from '../src/protocol/stream.js';
import { FOLDED_PAGE, foldedPageStart, foldRecords } from '../src/protocol/stream-fold.js';

let seq = 0;
const rec = (kind: StreamRecord['kind'], payload: Record<string, unknown>): StreamRecord => {
  seq += 1;
  return { sessionId: 's', runEpoch: 1, oarSeq: seq, globalSeq: seq, at: seq * 10, kind, payload };
};
const thought = (text: string, agentPath: string[] = []) =>
  rec('thinking', { frameType: 'agent_thought_chunk', agentPath, content: { kind: 'text', text } });
const said = (text: string) => rec('assistant', { frameType: 'agent_message_chunk', text });
const stream = (build: () => StreamRecord[]) => {
  seq = 0;
  return build();
};

describe('folded stream records', () => {
  test('a run of streamed words is one record; tools, other agents and turns end it', () => {
    const records = stream(() => [
      rec('user', { text: 'hi' }),
      thought('a'),
      thought('b'),
      thought('c', ['helper']),
      rec('tool', { stage: 'started' }),
      said('He'),
      said('llo'),
    ]);
    const folded = foldRecords(records);
    expect(folded.map((r) => [r.globalSeq, r.kind, (r as { lastSeq?: number }).lastSeq])).toEqual([
      [1, 'user', undefined],
      [2, 'thinking', 3],
      [4, 'thinking', undefined],
      [5, 'tool', undefined],
      [6, 'assistant', 7],
    ]);
    expect(folded[1]?.payload).toMatchObject({ content: { kind: 'text', text: 'ab' } });
    expect(folded[4]?.payload).toMatchObject({ text: 'Hello' });
    expect(foldRecords(folded)).toEqual(folded);
  });

  test('a page goes back to the message that opened a turn, past any amount of thinking', () => {
    const records = stream(() => [
      rec('user', { text: 'first' }),
      said('First answer.'),
      rec('user', { text: 'second' }),
      ...Array.from({ length: 5_000 }, () => thought('word ')),
      said('Second answer.'),
    ]);
    expect(foldedPageStart(records, records.length, 2, 1)).toBe(2);
    expect(foldedPageStart(records, records.length, 2, 2)).toBe(0);
  });

  test('a turn without end is cut at the most records', () => {
    const records = stream(() => Array.from({ length: 4_000 }, () => rec('tool', {})));
    expect(records.length - foldedPageStart(records, records.length, 200, 3)).toBe(
      FOLDED_PAGE.mostRecords,
    );
  });
});
