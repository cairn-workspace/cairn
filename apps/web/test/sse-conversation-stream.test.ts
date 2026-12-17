import type { ConversationMessagesResponse } from '@cairn/shared';
import { type InfiniteData, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityStore } from '../src/api/activity.js';
import { SSE_SILENCE_WATCHDOG_MS } from '../src/api/sse-connection.js';
import { agentTodoStore } from '../src/api/agent-todo.js';
import { liveTextStore, liveThinkingStore } from '../src/api/live-thinking.js';
import { type ConvHandle, FakeEventSource, startConv, stopAllTabStreams, stubTabFollow } from './tab-stream-harness.js';

const CONV = 'chief-t-740';

function freshClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function startStream(qc: QueryClient): ConvHandle {
  FakeEventSource.instances = [];
  const es = startConv(CONV, qc);
  es.fireOpen();
  return es;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  stubTabFollow();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 16));
  liveThinkingStore.clear(CONV);
  activityStore.clear(CONV);
  agentTodoStore.clear(CONV);
});

afterEach(() => {
  stopAllTabStreams();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  liveThinkingStore.clear(CONV);
  activityStore.clear(CONV);
  agentTodoStore.clear(CONV);
});

describe('confirmed user message visibility', () => {
  // OAR vNext retired the queue-capsule / deliveredQueue machinery: a delivery
  // is now cached as an ordinary transcript row in the target conversation.
  it('caches a delivered user message into the target conversation by identity', () => {
    const qc = freshClient();
    const onMessage = vi.fn();
    const delivered = { id: 'delivered-rollover', role: 'user', content: 'Identical words', createdAt: 5 };
    const envelope = { messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
    qc.setQueryData(['messages', 'replacement-build', 'pages'], { pages: [envelope], pageParams: [null] });
    const source = startConv(CONV, qc, { onMessage });
    source.fireOpen();
    source.push({
      type: 'message',
      conversationId: 'replacement-build',
      message: delivered,
      deliveredQueue: { conversationId: CONV, messageId: 'source-queued' },
    });
    expect(qc.getQueryData(['messages', 'replacement-build', 'pages'])).toMatchObject({
      pages: [{ messages: [delivered] }],
    });
    expect(onMessage).toHaveBeenCalledWith(delivered);
    source.stop();
    qc.clear();
  });

  it('deduplicates repeated deliveries of the same message id', () => {
    const qc = freshClient();
    const message = { id: 'delivered', role: 'user', content: 'Identical words', createdAt: 5 };
    const envelope = { messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
    qc.setQueryData(['messages', CONV, 'pages'], { pages: [envelope], pageParams: [null] });
    const es = startConv(CONV, qc, {});
    es.fireOpen();
    es.push({ type: 'message', message });
    es.push({ type: 'message', message });
    expect(qc.getQueryData(['messages', CONV, 'pages'])).toMatchObject({
      pages: [{ messages: [message] }],
    });
    es.stop();
    qc.clear();
  });

  it('ignores a queued capsule (deliverAfterStop) on the wire', () => {
    const qc = freshClient();
    const envelope = { messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
    qc.setQueryData(['messages', CONV, 'pages'], { pages: [envelope], pageParams: [null] });
    const es = startConv(CONV, qc, {});
    es.fireOpen();
    es.push({
      type: 'message',
      message: { id: 'queued-1', role: 'user', content: 'Wait for the current turn', createdAt: 3, deliverAfterStop: false },
    });
    expect(qc.getQueryData(['messages', CONV, 'pages'])).toEqual({
      pages: [envelope],
      pageParams: [null],
    });
    es.stop();
    qc.clear();
  });

  it.each(['pending', 'settled'])('never loses a published confirmation to a %s read', async (state) => {
    const qc = freshClient();
    const key = ['messages', CONV, 'pages'];
    const envelope = { messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
    const initial: InfiniteData<ConversationMessagesResponse> = { pages: [envelope], pageParams: [null] };
    const message = { id: 'new-user', role: 'user' as const, content: 'Keep my confirmation', createdAt: 3 };
    const reply = { id: 'reply', role: 'assistant' as const, content: 'A saved reply', createdAt: 4 };
    const fresh = { ...initial, pages: [{ ...envelope, messages: [message, reply] }] };
    let finish = (_value: typeof initial) => {};
    const earlier = new Promise<typeof initial>((resolve) => { finish = resolve; });
    let finishFollowUp = (_value: typeof initial) => {};
    const followUp = new Promise<typeof initial>((resolve) => { finishFollowUp = resolve; });
    const queryFn = vi.fn<() => Promise<typeof initial>>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(earlier)
      .mockReturnValue(followUp);
    qc.setQueryData(key, initial);
    const observer = new QueryObserver(qc, { queryKey: key, queryFn, staleTime: Infinity });
    const published: (string[] | undefined)[] = [];
    const stop = observer.subscribe(({ data }) => published.push(data?.pages[0]?.messages.map(({ id }) => id)));
    try {
      const es = startStream(qc);
      await vi.advanceTimersByTimeAsync(0);
      expect(queryFn).toHaveBeenCalledOnce();
      const read = qc.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
      const confirm = () => es.push({ type: 'message', message });
      if (state === 'pending') {
        confirm();
        expect(published.at(-1)).toEqual([message.id]);
      } else {
        void earlier.then(confirm);
      }
      finish(initial);
      await read;
      await vi.advanceTimersByTimeAsync(0);
      expect(published.at(-1)).toEqual([message.id]);
      finishFollowUp(fresh);
      await vi.advanceTimersByTimeAsync(0);

      const firstConfirmed = published.findIndex((ids) => ids?.includes(message.id));
      expect(firstConfirmed).toBeGreaterThanOrEqual(0);
      const afterConfirmation = published.slice(firstConfirmed);
      expect(afterConfirmation.filter((ids) => !ids?.includes(message.id))).toEqual([]);
      expect(afterConfirmation.at(-1)).toEqual([message.id, reply.id]);
      expect(queryFn).toHaveBeenCalledTimes(3);
    } finally {
      stop();
      qc.clear();
    }
  });

  it.each(['chief-t-740', 'build-740'])('shows %s events before a transcript read and deduplicates message IDs', (id) => {
    const qc = freshClient();
    const message = { id: 'user-740', role: 'user', content: 'Show this now', createdAt: 3 };
    const envelope = { messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null };
    const older = { ...envelope, messages: [{ ...message, id: 'older', createdAt: 1 }] };
    qc.setQueryData(['messages', id, 'pages'], {
      pages: [{ ...envelope, nextCursor: 'older' }, older],
      pageParams: [null, 'older'],
    });
    const es = startConv(id, qc, {});
    const stop = es.stop;
    es.fireOpen();
    es.push({ type: 'message', message });
    es.push({ type: 'message', message });
    expect(qc.getQueryData(['messages', id, 'pages'])).toEqual({
      pages: [{ ...envelope, messages: [message], nextCursor: 'older' }, older],
      pageParams: [null, 'older'],
    });
    stop();
    qc.clear();
  });
});

describe('existing faces unchanged (failure mode 4; #857 settle-handoff rewrote the clear semantics)', () => {
  it.each(['done', 'failed', 'stopped'])(
    'reads a missing Coordinator response after the step is %s',
    async (status) => {
      const qc = freshClient();
      const key = ['messages', CONV, 'pages'];
      const question = { id: 'question', role: 'user', content: 'Who are you?', createdAt: 1 };
      const answer = { id: 'answer', role: 'assistant', content: 'Coordinator', createdAt: 2 };
      let settled = false;
      const options = {
        queryKey: key,
        staleTime: Infinity,
        queryFn: async () => ({
          pages: [{ messages: settled ? [question, answer] : [question] }],
          pageParams: [null],
        }),
      };
      await qc.fetchQuery(options);
      const observer = new QueryObserver(qc, options);
      const unsubscribe = observer.subscribe(() => {});
      const es = startConv(CONV, qc, {});
      const stop = es.stop;
      es.fireOpen();
      settled = true;
      es.push({ type: 'step', step: { id: 's1', status } });
      await vi.advanceTimersByTimeAsync(0);
      expect(qc.getQueryData(key)).toEqual({
        pages: [{ messages: [question, answer] }],
        pageParams: [null],
      });
      stop();
      unsubscribe();
      qc.clear();
    },
  );

  it.each([true, false])('recovers a Coordinator response and retires typing when cached running is %s', async (cachedRunning) => {
    const qc = freshClient();
    const key = ['messages', CONV, 'pages'];
    const question = { id: 'question', role: 'user', content: 'Who are you?', createdAt: 1 };
    const answer = { id: 'answer', role: 'assistant', content: 'Coordinator', createdAt: 2 };
    let settled = false;
    qc.setQueryData(['chiefThreads', 'team-1'], [{ id: CONV, activeRun: cachedRunning ? { phase: 'chief' } : null }]);
    const options = {
      queryKey: key,
      staleTime: Infinity,
      queryFn: async () => ({
        pages: [{
          messages: settled ? [question, answer] : [question],
          activeRun: settled || !cachedRunning ? null : { phase: 'chief' },
        }],
        pageParams: [null],
      }),
    };
    await qc.fetchQuery(options);
    const observer = new QueryObserver(qc, options);
    const unsubscribe = observer.subscribe(() => {});
    const es = startConv(CONV, qc, {});
    const stop = es.stop;
    es.fireOpen();
    es.push({ type: 'thinking_delta', text: 'Finished thinking' });
    settled = true;
    for (let i = 0; i < 4; i++) {
      if (i === 1)
        qc.setQueryData(['chiefThreads', 'team-1'], [{ id: CONV, activeRun: null }]);
      es.push({ type: 'ping' });
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(qc.getQueryData(key)).toEqual({
      pages: [{ messages: [question, answer], activeRun: null }],
      pageParams: [null],
    });
    expect(liveThinkingStore.get(CONV)).toBe('');
    expect(FakeEventSource.instances).toHaveLength(1);
    stop();
    unsubscribe();
    qc.clear();
  });

  it('message event (assistant text row): messages and chief Tasks invalidated', () => {
    const qc = freshClient();
    const messages = ['messages', CONV, 'pages'];
    const tasks = ['tasks', 'team-1'];
    const otherTasks = ['tasks', 'team-other'];
    qc.setQueryData(messages, {
      pages: [{ messages: [], chips: null, historyEpoch: 0, activeRun: null, nextCursor: null }],
      pageParams: [null],
    });
    for (const key of [tasks, otherTasks]) qc.setQueryData(key, { entries: [] });
    const es = startStream(qc);
    es.push({
      type: 'message',
      message: { id: 'm1', role: 'assistant', content: '终稿', createdAt: 1 },
    });

    expect(qc.getQueryState(messages)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(tasks)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherTasks)?.isInvalidated).toBe(true);
  });

  it('a Coordinator message refreshes the Tasks read, where its questions are listed', () => {
    const qc = freshClient();
    const tasks = ['tasks', 'team-1'];
    const otherTasks = ['tasks', 'team-other'];
    for (const key of [tasks, otherTasks]) qc.setQueryData(key, { entries: [] });
    const es = startStream(qc);
    es.push({
      type: 'message',
      message: { id: 'm-q', role: 'assistant', content: 'question', createdAt: 1 },
    });

    expect(qc.getQueryState(tasks)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherTasks)?.isInvalidated).toBe(true);
  });

  it('a claim refreshes a cached pending page', async () => {
    const qc = freshClient();
    const key = ['messages', CONV, 'pages'];
    const wake = { id: 'user-wake', role: 'user', content: '[wake:failed]', createdAt: 1 };
    const boundary = { id: 'user-resumed', role: 'system', content: '', createdAt: 2 };
    let claimed = false;
    const options = {
      queryKey: key,
      staleTime: Infinity,
      queryFn: async () => ({ messages: claimed ? [wake, boundary] : [wake] }),
    };
    await qc.fetchQuery(options);
    const observer = new QueryObserver(qc, options);
    const unsubscribe = observer.subscribe(() => {});
    const es = startStream(qc);
    await vi.advanceTimersByTimeAsync(0);
    expect(qc.getQueryData(key)).toEqual({ messages: [wake] });
    claimed = true;
    es.push({ type: 'step', step: { id: 'resumed', buildId: CONV, kind: 'chief', machineId: null, createdAt: 2, status: 'claimed' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(qc.getQueryData(key)).toEqual({ messages: [wake, boundary] });
    unsubscribe();
    qc.clear();
  });

  it('step event: invalidates and refetches', () => {
    const qc = freshClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const es = startStream(qc);
    invalidate.mockClear();
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'chief', machineId: null, createdAt: 1, status: 'claimed' },
    });
    expect(invalidate).toHaveBeenCalled();
  });

  it('handlers pass through: onMessage/onStep receive payloads as usual', () => {
    const qc = freshClient();
    const onMessage = vi.fn();
    const onStep = vi.fn();
    FakeEventSource.instances = [];
    const started = startConv(CONV, qc, { onMessage, onStep });
    const es = started;
    es.fireOpen();
    es.push({
      type: 'message',
      message: { id: 'm1', role: 'assistant', content: '终稿', createdAt: 1 },
    });
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'chief', machineId: null, createdAt: 1, status: 'done' },
    });
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'm1', role: 'assistant' }),
    );
    expect(onStep).toHaveBeenCalledWith(expect.objectContaining({ id: 's1', status: 'done' }));
  });
});

describe('activity phase single slot (#905)', () => {
  it('activity events enter the slot; later overrides earlier (single-slot semantics)', () => {
    const es = startStream(freshClient());
    es.push({
      type: 'activity',
      activity: { stepId: 's1', phase: 'thinking', at: 100 },
    });
    expect(activityStore.get(CONV)).toEqual({ stepId: 's1', phase: 'thinking', at: 100 });
    es.push({
      type: 'activity',
      activity: { stepId: 's1', phase: 'tool', tool: 'bash', at: 200 },
    });
    expect(activityStore.get(CONV)).toEqual({
      stepId: 's1',
      phase: 'tool',
      tool: 'bash',
      at: 200,
    });
  });

  it('step final state (done/failed/stopped) clears the slot; claimed does not', () => {
    for (const status of ['done', 'failed', 'stopped'] as const) {
      activityStore.clear(CONV);
      const es = startStream(freshClient());
      es.push({ type: 'activity', activity: { stepId: 's1', phase: 'thinking', at: 100 } });
      es.push({
        type: 'step',
        step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status },
      });
      expect(activityStore.get(CONV)).toBeNull();
    }
    activityStore.clear(CONV);
    const es = startStream(freshClient());
    es.push({ type: 'activity', activity: { stepId: 's1', phase: 'thinking', at: 100 } });
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status: 'claimed' },
    });
    expect(activityStore.get(CONV)).not.toBeNull();
  });

  it('the new subscription clears stale activity before the live snapshot', () => {
    activityStore.set(CONV, { stepId: 's0', phase: 'thinking', at: 50 });
    const qc = freshClient();
    FakeEventSource.instances = [];
    const started = startConv(CONV, qc, {});
    expect(activityStore.get(CONV)).toBeNull();

    const es = started;
    es.fireOpen();
    es.push({ type: 'activity', activity: { stepId: 's1', phase: 'tool', tool: 'read', at: 300 } });
    expect(activityStore.get(CONV)).toMatchObject({ phase: 'tool', tool: 'read' });
  });
});

describe('thinking increments (#1308)', () => {
  const thinkingRow = {
    id: 'm-think',
    role: 'assistant' as const,
    content: [{ type: 'thinking', thinking: 'REASONING-MARKER-1308' }],
    createdAt: 1,
  };

  it('thinking_delta enters only the thinking buffer, not the body buffer', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: 'REASONING-MARKER-1308' });
    expect(liveThinkingStore.get(CONV)).toBe('REASONING-MARKER-1308');
  });

  it('stale thinking is cleared before the live snapshot', () => {
    liveThinkingStore.append(CONV, '旧思考');
    FakeEventSource.instances = [];
    const started = startConv(CONV, freshClient(), {});
    expect(liveThinkingStore.get(CONV)).toBe('');
    const es = started;
    es.fireOpen();
    es.push({ type: 'thinking_delta', text: '补发思考' });
    expect(liveThinkingStore.get(CONV)).toBe('补发思考');
  });

  it('activity resetLive clears the in-flight thinking (fallback round)', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: '旧轮思考' });
    expect(liveThinkingStore.get(CONV)).toBe('旧轮思考');

    es.push({
      type: 'activity',
      activity: { stepId: 's1', phase: 'starting', at: 1 },
    });
    expect(liveThinkingStore.get(CONV)).toBe('旧轮思考');
    es.push({
      type: 'activity',
      activity: { stepId: 's1', phase: 'starting', at: 2, resetLive: true },
    });
    expect(liveThinkingStore.get(CONV)).toBe('');
  });

  it('the new thinking snapshot does not stack on top of the old one', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: '断线前' });
    vi.advanceTimersByTime(SSE_SILENCE_WATCHDOG_MS);
    const rebuilt = es;
    rebuilt.fireOpen();
    expect(liveThinkingStore.get(CONV)).toBe('');
    rebuilt.push({ type: 'thinking_delta', text: '断线前后缀' });
    expect(liveThinkingStore.get(CONV)).toBe('断线前后缀');
  });

  it('thinking segment rows record the handoff: once the row is in messages the visible buffer is empty', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: 'REASONING-MARKER-1308' });
    es.push({ type: 'message', message: thinkingRow });
    expect(liveThinkingStore.get(CONV)).toBe('REASONING-MARKER-1308');
    expect(liveThinkingStore.getVisible(CONV, new Set())).toBe('REASONING-MARKER-1308');
    expect(liveThinkingStore.getVisible(CONV, new Set(['m-think']))).toBe('');
  });

  it('body rows do not record the thinking handoff', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: '仍在飞' });
    es.push({
      type: 'message',
      message: { id: 'm-text', role: 'assistant', content: '终稿', createdAt: 2 },
    });
    expect(liveThinkingStore.getVisible(CONV, new Set(['m-text']))).toBe('仍在飞');
  });

  it('toolcall, thinking-only, and attachment-only assistant rows do not settle or clear liveTextStore', () => {
    liveTextStore.clear(CONV);
    const es = startStream(freshClient());
    es.push({ type: 'text_delta', text: '新开任务排查' });
    expect(liveTextStore.getVisible(CONV, new Set())).toBe('新开任务排查');

    es.push({
      type: 'message',
      message: {
        id: 'dispatch-call-w1',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: { id: 'dispatch-w1', name: 'dispatch_task', arguments: { title: '排查' } },
        },
        createdAt: 2,
      },
    });
    es.push({ type: 'message', message: thinkingRow });
    es.push({
      type: 'message',
      message: {
        id: 'worker-attach-a1',
        role: 'assistant',
        content: '[attachment:report.txt|storage-k1]',
        createdAt: 4,
      },
    });
    es.push({
      type: 'message',
      message: {
        id: 'attach-a2',
        role: 'assistant',
        content: '[attachment:chart.html|storage-k2]',
        createdAt: 4,
      },
    });
    es.push({
      type: 'message',
      message: {
        id: 'ask-q1',
        role: 'assistant',
        content: JSON.stringify({
          kind: 'question',
          requestId: 'ask-q1',
          status: 'pending',
          questions: [{ header: '确认', question: '继续吗？', options: [{ label: '继续' }] }],
          answers: null,
        }),
        createdAt: 4,
      },
    });
    expect(
      liveTextStore.getVisible(
        CONV,
        new Set(['dispatch-call-w1', 'm-think', 'worker-attach-a1', 'attach-a2', 'ask-q1']),
      ),
    ).toBe('新开任务排查');

    es.push({
      type: 'message',
      message: {
        id: 'chief-msg-s1-seg-0',
        role: 'assistant',
        content: [{ type: 'text', text: '新开任务排查' }],
        createdAt: 5,
      },
    });
    expect(
      liveTextStore.getVisible(
        CONV,
        new Set([
          'dispatch-call-w1',
          'm-think',
          'worker-attach-a1',
          'attach-a2',
          'ask-q1',
          'chief-msg-s1-seg-0',
        ]),
      ),
    ).toBe('');
  });

  it('step final state clears the thinking buffer; claimed does not', () => {
    const es = startStream(freshClient());
    es.push({ type: 'thinking_delta', text: '段' });
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status: 'claimed' },
    });
    expect(liveThinkingStore.get(CONV)).toBe('段');
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status: 'done' },
    });
    expect(liveThinkingStore.get(CONV)).toBe('');
  });
});

describe('agent todo list single slot (#1524)', () => {
  const todoEvent = (items: { text: string; state: 'todo' | 'doing' | 'done' }[]) => ({
    type: 'agent_todo' as const,
    todo: { stepId: 's1', at: 100, items },
  });

  it('agent_todo events enter the slot; later overrides earlier (whole-table replacement)', () => {
    const es = startStream(freshClient());
    es.push(todoEvent([{ text: '第一条', state: 'todo' }]));
    expect(agentTodoStore.get(CONV)).toMatchObject({
      stepId: 's1',
      items: [{ text: '第一条', state: 'todo' }],
    });
    es.push(todoEvent([{ text: '第二条', state: 'doing' }]));
    expect(agentTodoStore.get(CONV)).toMatchObject({
      stepId: 's1',
      items: [{ text: '第二条', state: 'doing' }],
    });
  });

  it('step final state (done/failed/stopped) clears the slot and liveTextStore; claimed does not', () => {
    const es = startStream(freshClient());
    for (const status of ['done', 'failed', 'stopped'] as const) {
      agentTodoStore.clear(CONV);
      liveTextStore.clear(CONV);
      es.push(todoEvent([{ text: '条目', state: 'todo' }]));
      es.push({ type: 'text_delta', text: '我先看一下你的截图。' });
      expect(liveTextStore.get(CONV)).toBe('我先看一下你的截图。');
      es.push({
        type: 'step',
        step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status },
      });
      expect(agentTodoStore.get(CONV)).toBeNull();
      expect(liveTextStore.get(CONV)).toBe('');
    }
    agentTodoStore.clear(CONV);
    liveTextStore.clear(CONV);
    es.push(todoEvent([{ text: '条目', state: 'todo' }]));
    es.push({ type: 'text_delta', text: '仍在输出' });
    es.push({
      type: 'step',
      step: { id: 's1', buildId: CONV, kind: 'plan', machineId: null, createdAt: 1, status: 'claimed' },
    });
    expect(agentTodoStore.get(CONV)).not.toBeNull();
    expect(liveTextStore.get(CONV)).toBe('仍在输出');
  });

  it('the new subscription clears the old list before the live snapshot', () => {
    agentTodoStore.set(CONV, { stepId: 's0', at: 50, items: [{ text: '旧', state: 'todo' }] });
    FakeEventSource.instances = [];
    const started = startConv(CONV, freshClient(), {});
    expect(agentTodoStore.get(CONV)).toBeNull();
    const es = started;
    es.fireOpen();
    es.push(todoEvent([{ text: '补发', state: 'doing' }]));
    expect(agentTodoStore.get(CONV)).toMatchObject({ items: [{ text: '补发', state: 'doing' }] });
  });
});
