import type { RawEvent } from '@botiverse/oar';
import { expect, test } from 'vitest';
import { mapOarRawEvent } from '../src/engine/stream-mapper.js';

function chunkEvent(text: string): RawEvent {
  return {
    kind: 'frame',
    seq: 10,
    sessionId: 'sess-ag-1',
    agentPath: [],
    receivedAt: 1_798_704_043_456,
    body: {
      type: 'agent_message_chunk',
      events: [{ kind: 'text_delta', text }],
      native: {},
    },
  };
}

test('stream-mapper isolates standalone Antigravity quota notices from assistant replies', () => {
  const notice =
    '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n';
  const mapped = mapOarRawEvent(chunkEvent(notice));
  expect(mapped).toHaveLength(1);
  expect(mapped[0]?.kind).toBe('lifecycle');
  expect(mapped[0]?.payload).toMatchObject({ event: 'quota_notice' });

  const quoted =
    'The CLI says: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.';
  const mappedQuoted = mapOarRawEvent(chunkEvent(quoted));
  expect(mappedQuoted).toHaveLength(1);
  expect(mappedQuoted[0]?.kind).toBe('assistant');

  const normal = 'PR #8920 已合入 main。';
  const mappedNormal = mapOarRawEvent(chunkEvent(normal));
  expect(mappedNormal).toHaveLength(1);
  expect(mappedNormal[0]?.kind).toBe('assistant');
});
