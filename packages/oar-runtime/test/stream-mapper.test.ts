import type { Frame, ResponseRecord } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { mapOarRawEvent } from '../src/stream-mapper.js';

describe('OAR stream event normalization', () => {
  test('maps raw runtime frame events into ordered Cairn stream kinds', () => {
    const frame: Frame = {
      sessionId: 'native-1',
      agentPath: ['root'],
      seq: 7,
      receivedAt: 1_007,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [
          { kind: 'user_message', input: 'Inspect', evidence: 'acknowledged' },
          { kind: 'text_delta', text: 'hello', messageId: 'message-1' },
          { kind: 'reasoning', content: { kind: 'text', text: 'thinking' } },
          { kind: 'tool_call_started', callId: 'call-1', tool: 'shell', input: 'ls' },
          { kind: 'tool_call_ended', callId: 'call-1', result: 'ok', exitCode: 0 },
          { kind: 'usage', usage: { tokens: { input: 3, output: 2 } } },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    };

    const mapped = mapOarRawEvent(frame);
    expect(mapped.map((part) => part.kind)).toEqual([
      'user',
      'assistant',
      'thinking',
      'tool',
      'tool',
      'usage',
      'lifecycle',
    ]);
    expect(mapped.every((part) => part.at === 1_007)).toBe(true);
    expect(mapped[1]).toMatchObject({
      payload: { text: 'hello', messageId: 'message-1', sourceSeq: 7, agentPath: ['root'] },
    });
    expect(mapped[6]).toMatchObject({ payload: { event: 'turn_ended', outcome: 'completed' } });
  });

  test('attaches runtime_exited FailureClass on non-zero exited response', () => {
    const exited: ResponseRecord = {
      sessionId: 'native-2',
      agentPath: [],
      seq: 2,
      receivedAt: 1_008,
      kind: 'response',
      requestId: 'req-exit-1',
      body: { kind: 'exited', code: 1 },
    };

    const mapped = mapOarRawEvent(exited);
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({
      kind: 'error',
      payload: {
        event: 'exited',
        code: 1,
        failure: 'runtime_exited',
      },
    });
  });
});
