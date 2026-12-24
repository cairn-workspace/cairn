import { describe, expect, test, vi } from 'vitest';
import { cutIn, type OarRuntimeSession, type RawEvent } from '../src/index.js';

type Frame = Extract<RawEvent, { kind: 'frame' }>;
type Events = Frame['body']['events'];

function liveSession(options: { readonly steer?: boolean } = {}) {
  const log: string[] = [];
  const records: RawEvent[] = [];
  const observers = new Set<(record: RawEvent) => void>();
  let running = true;
  const push = (record: Record<string, unknown>) => {
    const full = {
      seq: records.length,
      receivedAt: 0,
      sessionId: 'live',
      agentPath: [],
      ...record,
    } as unknown as RawEvent;
    records.push(full);
    for (const observer of observers) observer(full);
  };
  const frame = (...events: readonly unknown[]) => {
    if (events.some((event) => (event as { kind: string }).kind === 'turn_ended')) running = false;
    push({ kind: 'frame', body: { type: 'x', native: {}, events: events as Events } });
  };
  const session: OarRuntimeSession = {
    id: 'live',
    status: () => ({ value: running ? { kind: 'running', sinceSeq: 0 } : { kind: 'idle' } }),
    records: () => records,
    rawEvents: (observer) => {
      observers.add(observer);
      return () => observers.delete(observer);
    },
    prompt: async () => ({ kind: 'accepted' }),
    deliver: async (text, deliverOptions) => {
      log.push(`${deliverOptions?.when ?? 'now'}${running ? ' mid-turn' : ''}: ${text}`);
      return {
        landed: running ? 'steered' : 'prompted',
        inputId: 'in-1',
        result: { kind: 'accepted' },
      };
    },
    abort: async () => {
      log.push('abort');
      queueMicrotask(() => frame({ kind: 'turn_ended', outcome: { kind: 'aborted' } }));
      return { kind: 'accepted' };
    },
    dispose: async () => {},
    ...(options.steer === false ? {} : { steer: async () => ({ kind: 'accepted' as const }) }),
  };
  return { session, log, frame, push };
}

describe('cutting in on a running answer', () => {
  test('stops text that is being written and asks the new message as the next turn', async () => {
    const live = liveSession();
    live.frame({ kind: 'text_delta', text: 'He went down the stairs, counting' });

    const result = await cutIn(live.session, 'Make the keeper a cat.');

    expect(live.log).toEqual(['abort', 'now: Make the keeper a cat.']);
    expect(result.landed).toBe('prompted');
  });

  test('lets the command that is running finish, then stops before the next step', async () => {
    const live = liveSession();
    live.frame({ kind: 'tool_call_started', callId: 'c1', name: 'Bash', input: {} });
    const sent = cutIn(live.session, 'use the other branch', { maxWaitMs: 60_000 });
    await Promise.resolve();
    expect(live.log).toEqual([]);

    live.frame({ kind: 'tool_call_ended', callId: 'c1' });
    await sent;

    expect(live.log).toEqual(['abort', 'now: use the other branch']);
  });

  test('stops a command that outlasts the wait', async () => {
    vi.useFakeTimers();
    try {
      const live = liveSession();
      live.frame({ kind: 'tool_call_started', callId: 'c1', name: 'Bash', input: {} });
      const sent = cutIn(live.session, 'stop that', { maxWaitMs: 5_000 });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(live.log).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      await sent;
      expect(live.log).toEqual(['abort', 'now: stop that']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not stop anything when the answer ends by itself first', async () => {
    const live = liveSession();
    live.frame({ kind: 'tool_call_started', callId: 'c1', name: 'Bash', input: {} });
    const sent = cutIn(live.session, 'next', { maxWaitMs: 60_000 });
    live.frame(
      { kind: 'tool_call_ended', callId: 'c1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    );
    await sent;
    expect(live.log).toEqual(['now: next']);
  });

  test('carries a message the stop threw away', async () => {
    const live = liveSession();
    live.push({
      kind: 'request',
      id: 'r1',
      direction: 'toRuntime',
      body: { kind: 'steer', inputId: 'u-1', input: 'also check the tests' },
    });
    live.session.abort = async () => {
      live.log.push('abort');
      live.frame(
        { kind: 'input_dropped', reason: 'turn_interrupted', requestId: 'r1', inputId: 'u-1' },
        { kind: 'turn_ended', outcome: { kind: 'aborted' } },
      );
      return { kind: 'accepted' };
    };
    await cutIn(live.session, 'and the docs');
    expect(live.log).toEqual(['abort', 'now: also check the tests\n\nand the docs']);
  });

  test('leaves the stopping to the runtime when it cannot take a message mid-turn', async () => {
    const live = liveSession({ steer: false });
    await cutIn(live.session, 'hello');
    expect(live.log).toEqual(['interrupt mid-turn: hello']);
  });
});
