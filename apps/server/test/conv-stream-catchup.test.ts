import type { ConversationStepEvent, TranscriptRow } from '@cairn/shared';
import { conversationStreamEventSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  CONV_TEXT_BUFFER_MAX_BYTES,
  CONV_TEXT_BUFFER_MAX_CONVS,
  ConversationStreamHub,
  type TeamStreamConnection,
} from '../src/services/events.js';

class FakeConn implements TeamStreamConnection {
  readonly frames: object[] = [];
  private seq = 0;
  nextSeq(): number {
    return ++this.seq;
  }
  send(payload: object): Promise<void> {
    this.frames.push(payload);
    return Promise.resolve();
  }
}

function stepRow(
  buildId: string,
  status: ConversationStepEvent['step']['status'],
): ConversationStepEvent['step'] {
  return {
    id: 'step-1',
    buildId,
    kind: 'chief',
    machineId: 'm-1',
    createdAt: 1,
    status,
    checkpointCommit: null,
    skillInjection: null,
  };
}

function textFrames(conn: FakeConn): string[] {
  return conn.frames
    .filter(
      (f): f is { type: string; text: string } => (f as { type: string }).type === 'text_delta',
    )
    .map((f) => f.text);
}

function subscribeFresh(hub: ConversationStreamHub, conversationId: string): FakeConn {
  const conn = new FakeConn();
  hub.subscribe(conversationId, conn);
  return conn;
}

describe('hub buffer: entry catch-up and seams (#740 failure modes 1 and 6)', () => {
  test('deltas missed during the zero-subscriber period are caught up in one go on subscribe, then normal increments', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '正在');
    hub.publishTextDelta('c1', '分析仓库');
    const conn = new FakeConn();
    hub.subscribe('c1', conn);
    expect(textFrames(conn)).toEqual(['正在分析仓库']);
    hub.publishTextDelta('c1', '结构');
    expect(textFrames(conn)).toEqual(['正在分析仓库', '结构']);
  });

  test('catch-up frames pass the shared vocabulary schema (wire unchanged)', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '前缀');
    const conn = new FakeConn();
    hub.subscribe('c1', conn);
    const replay = conn.frames.find((f) => (f as { type: string }).type === 'text_delta');
    expect(replay).toBeDefined();
    expect(conversationStreamEventSchema.parse(replay)).toBeTruthy();
  });

  test('empty buffer, zero catch-up', () => {
    const hub = new ConversationStreamHub();
    const conn = new FakeConn();
    hub.subscribe('c1', conn);
    hub.publishMessage('c1', {
      id: 'm1',
      role: 'user',
      content: 'hi',
      createdAt: 1,
    } as TranscriptRow);
    expect(textFrames(conn)).toEqual([]);
  });
});

describe('hub buffer: clear points (#740 failure mode 2)', () => {
  test('clear points (#955 segment-boundary law): text lines / user lines cleared, tool lines and thinking-only lines not', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '段一');
    hub.publishMessage('c1', {
      id: 'm1',
      role: 'assistant',
      content: [{ type: 'text', text: '终稿' }],
      createdAt: 1,
    } as unknown as TranscriptRow);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual([]);
    hub.publishTextDelta('c1', '段二');
    hub.publishMessage('c1', {
      id: 'm2',
      role: 'assistant',
      content: { kind: 'toolcall', call: { name: 'bash' } },
      createdAt: 2,
    } as unknown as TranscriptRow);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual(['段二']);
    hub.publishMessage('c1', {
      id: 'm2b',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: '想一下' }],
      createdAt: 3,
    } as unknown as TranscriptRow);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual(['段二']);
    hub.publishTextDelta('c1', '段三');
    hub.publishMessage('c1', {
      id: 'm3',
      role: 'user',
      content: '再来',
      createdAt: 4,
    } as TranscriptRow);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual([]);
  });

  test('step terminal clears (done/failed/stopped); claimed does not', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '段');
    hub.publishStep('c1', stepRow('c1', 'claimed'));
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual(['段']);
    for (const status of ['done', 'failed', 'stopped'] as const) {
      hub.publishTextDelta('c1', '段');
      hub.publishStep('c1', stepRow('c1', status));
      expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual([]);
    }
  });

  test('dead turn with no terminal: next turn user line entering clears it (cross-turn staleness fallback)', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '死回合残段');
    hub.publishMessage('c1', {
      id: 'm9',
      role: 'user',
      content: '新回合',
      createdAt: 9,
    } as TranscriptRow);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual([]);
  });

  test('clearConversationBuffer (rewind channel): explicit clear then zero catch-up', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '残段');
    hub.clearConversationBuffer('c1');
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual([]);
  });
});

describe('hub thinking buffer (#1308): closing a body segment must not wipe the just-written thinking snapshot', () => {
  function thinkingFrames(conn: FakeConn): string[] {
    return conn.frames
      .filter(
        (f): f is { type: string; text: string } =>
          (f as { type: string }).type === 'thinking_delta',
      )
      .map((f) => f.text);
  }

  test('assistant text line keeps the thinking snapshot while clearing the body buffer and active phase', () => {
    const hub = new ConversationStreamHub();
    hub.publishThinkingDelta('c1', 'REASONING-MARKER-1308');
    hub.publishTextDelta('c1', '草稿');
    hub.publishActivity('c1', {
      stepId: 'step-1',
      at: 100,
      phase: 'thinking',
    });
    hub.publishMessage('c1', {
      id: 'm-text',
      role: 'assistant',
      content: [{ type: 'text', text: '终稿' }],
      createdAt: 1,
    } as unknown as TranscriptRow);
    const conn = subscribeFresh(hub, 'c1');
    expect(thinkingFrames(conn)).toEqual(['REASONING-MARKER-1308']);
    expect(textFrames(conn)).toEqual([]);
    expect(conn.frames.filter((f) => (f as { type: string }).type === 'activity')).toEqual([]);
  });

  test('user lines and step terminals still clear the thinking snapshot', () => {
    const userHub = new ConversationStreamHub();
    userHub.publishThinkingDelta('c1', 'REASONING-MARKER-1308');
    userHub.publishMessage('c1', {
      id: 'm-user',
      role: 'user',
      content: '新回合',
      createdAt: 2,
    } as TranscriptRow);
    expect(thinkingFrames(subscribeFresh(userHub, 'c1'))).toEqual([]);

    const stepHub = new ConversationStreamHub();
    stepHub.publishThinkingDelta('c1', 'REASONING-MARKER-1308');
    stepHub.publishStep('c1', stepRow('c1', 'done'));
    expect(thinkingFrames(subscribeFresh(stepHub, 'c1'))).toEqual([]);
  });
});

describe('hub buffer: boundaries (#740 failure modes 3/4/5)', () => {
  test('byte cap keeps the tail and drops the head: over-limit segment catch-up = longest tail suffix within the cap', () => {
    const hub = new ConversationStreamHub();
    const head = 'a'.repeat(64 * 1024);
    const tail = '尾部'.repeat(48 * 1024);
    hub.publishTextDelta('c1', head + tail);
    const conn = new FakeConn();
    hub.subscribe('c1', conn);
    const [replay] = textFrames(conn);
    expect(replay).toBeDefined();
    expect(Buffer.byteLength(replay!)).toBeLessThanOrEqual(CONV_TEXT_BUFFER_MAX_BYTES);
    expect((head + tail).endsWith(replay!)).toBe(true);
    expect(replay!.length).toBeGreaterThan(0);
  });

  test('buffer session-count cap: the (N+1)-th session entering evicts the oldest buffer', () => {
    const hub = new ConversationStreamHub();
    for (let i = 0; i < CONV_TEXT_BUFFER_MAX_CONVS; i++) hub.publishTextDelta(`c${i}`, `段${i}`);
    hub.publishTextDelta('c-new', '新段');
    expect(textFrames(subscribeFresh(hub, 'c0'))).toEqual([]);
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual(['段1']);
    expect(textFrames(subscribeFresh(hub, 'c-new'))).toEqual(['新段']);
  });

  test('multiple subscribers: each entering gets one catch-up of its own, no crosstalk', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '前缀');
    const first = new FakeConn();
    hub.subscribe('c1', first);
    hub.publishTextDelta('c1', '一');
    const second = new FakeConn();
    hub.subscribe('c1', second);
    hub.publishTextDelta('c1', '二');
    expect(textFrames(first)).toEqual(['前缀', '一', '二']);
    expect(textFrames(second)).toEqual(['前缀一', '二']);
  });

  test('cross-session isolation: session A buffer does not enter session B stream', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('cA', 'A 的段');
    expect(textFrames(subscribeFresh(hub, 'cB'))).toEqual([]);
  });

  test('json-stringified question rows and attachment-only rows do not wipe the live text catch-up buffer', () => {
    const hub = new ConversationStreamHub();
    hub.publishTextDelta('c1', '新开任务排查');
    hub.publishMessage('c1', {
      id: 'ask-q1',
      role: 'assistant',
      content: JSON.stringify({
        kind: 'question',
        requestId: 'ask-q1',
        status: 'pending',
        questions: [{ header: '确认', question: '继续吗？', options: [{ label: '继续' }] }],
        answers: null,
      }),
      createdAt: 1,
    });
    hub.publishMessage('c1', {
      id: 'attach-1',
      role: 'assistant',
      content: '[attachment:a.txt|k1]',
      createdAt: 2,
    });
    hub.publishMessage('c1', {
      id: 'worker-attach-1',
      role: 'assistant',
      content: '[attachment:b.txt|k2]',
      createdAt: 3,
    });
    expect(textFrames(subscribeFresh(hub, 'c1'))).toEqual(['新开任务排查']);
  });
});

describe('hub activity phase (#905)', () => {
  const act = (phase: 'thinking' | 'tool' | 'responding', at: number, extra?: object) =>
    ({ stepId: 'step-1', at, phase, ...extra }) as import('@cairn/shared').StepActivity;

  function activityFrames(conn: FakeConn): unknown[] {
    return conn.frames.filter((f) => (f as { type: string }).type === 'activity');
  }

  test('A1/A3/A5: multiple activity entries during zero-subscriber period -> catch-up carries only the last, frames pass the vocabulary', () => {
    const hub = new ConversationStreamHub();
    hub.publishActivity('c1', act('thinking', 100));
    hub.publishActivity('c1', act('tool', 200, { tool: 'bash', tokens: { input: 10, output: 3 } }));
    const conn = new FakeConn();
    hub.subscribe('c1', conn);
    const frames = activityFrames(conn);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'activity',
      activity: {
        stepId: 'step-1',
        at: 200,
        phase: 'tool',
        tool: 'bash',
        tokens: { input: 10, output: 3 },
      },
    });
    expect(conversationStreamEventSchema.parse(frames[0])).toBeTruthy();
    hub.publishActivity('c1', act('responding', 300));
    expect(activityFrames(conn)).toHaveLength(2);
  });

  test('A2: step terminal (done/failed/stopped) clears activity; claimed does not', () => {
    for (const status of ['done', 'failed', 'stopped'] as const) {
      const hub = new ConversationStreamHub();
      hub.publishActivity('c1', act('thinking', 100));
      hub.publishStep('c1', stepRow('c1', status));
      const conn = subscribeFresh(hub, 'c1');
      expect(activityFrames(conn)).toHaveLength(0);
    }
    const hub = new ConversationStreamHub();
    hub.publishActivity('c1', act('thinking', 100));
    hub.publishStep('c1', stepRow('c1', 'claimed'));
    const conn = subscribeFresh(hub, 'c1');
    expect(activityFrames(conn)).toHaveLength(1);
  });

  test('A2: clearConversationBuffer (rewind channel) also clears activity', () => {
    const hub = new ConversationStreamHub();
    hub.publishActivity('c1', act('thinking', 100));
    hub.clearConversationBuffer('c1');
    expect(activityFrames(subscribeFresh(hub, 'c1'))).toHaveLength(0);
  });

  test('A4: cross-session isolation -- A phase does not enter B catch-up or live stream', () => {
    const hub = new ConversationStreamHub();
    hub.publishActivity('cA', act('thinking', 100));
    const b = subscribeFresh(hub, 'cB');
    expect(activityFrames(b)).toHaveLength(0);
    hub.publishActivity('cA', act('tool', 200, { tool: 'read' }));
    expect(activityFrames(b)).toHaveLength(0);
  });

  test('buffer session-count cap evicts the activity single slot by the same law (unbounded-memory defense)', () => {
    const hub = new ConversationStreamHub();
    for (let i = 0; i <= CONV_TEXT_BUFFER_MAX_CONVS; i++) {
      hub.publishActivity(`c${i}`, act('thinking', i));
    }
    expect(activityFrames(subscribeFresh(hub, 'c0'))).toHaveLength(0);
    expect(activityFrames(subscribeFresh(hub, `c${CONV_TEXT_BUFFER_MAX_CONVS}`))).toHaveLength(1);
  });
});

describe('hub agent todo list (#1524)', () => {
  const list = (at: number) =>
    ({
      stepId: 'step-1',
      at,
      items: [
        { text: '通读 poteto 的推文观点', state: 'todo' },
        { text: '开票沉淀注释规则', state: 'doing' },
        { text: '查 pi 模型上下文是不是都 1M', state: 'done' },
      ],
    }) as import('@cairn/shared').AgentTodo;

  function todoFrames(conn: FakeConn): unknown[] {
    return conn.frames.filter((f) => (f as { type: string }).type === 'agent_todo');
  }

  test('the list reaches live subscribers but is never replayed: a reload reads it from the messages page', () => {
    const hub = new ConversationStreamHub();
    const live = subscribeFresh(hub, 'c1');
    hub.publishAgentTodo('c1', list(100));
    expect(todoFrames(live)).toEqual([{ type: 'agent_todo', todo: list(100) }]);
    expect(conversationStreamEventSchema.parse(todoFrames(live)[0])).toBeTruthy();
    expect(todoFrames(subscribeFresh(hub, 'c1'))).toHaveLength(0);
    expect(todoFrames(subscribeFresh(hub, 'c2'))).toHaveLength(0);
  });
});
