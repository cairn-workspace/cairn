import { readdirSync, readFileSync } from 'node:fs';
import { conversationStreamEventSchema } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  ConversationStreamHub,
  createSerialConnection,
  SSE_MAX_PENDING_WRITES,
  StreamSessionRegistry,
  TeamStreamHub,
} from '../src/services/system/events.js';
import { bootServer, ownBuildConversation } from './helpers.js';

async function headersOf(app: ReturnType<typeof bootServer>['app'], path: string) {
  const ctrl = new AbortController();
  const res = await app.request(path, { signal: ctrl.signal });
  const headers = {
    type: res.headers.get('content-type'),
    buffering: res.headers.get('x-accel-buffering'),
    cache: res.headers.get('cache-control'),
  };
  ctrl.abort();
  await res.body?.cancel().catch(() => {});
  return headers;
}

describe('queue delivery rollover and stream locality', () => {
  test('rollover forwards a valid destination envelope without changing source live buffers', () => {
    const hub = new ConversationStreamHub();
    const sourceFrames: object[] = [];
    const targetFrames: object[] = [];
    hub.publishTextDelta('source', 'Source reply');
    hub.publishThinkingDelta('source', 'Source thinking');
    hub.subscribe('source', {
      nextSeq: () => 1,
      send: async (event) => {
        sourceFrames.push(event);
      },
    });
    hub.subscribe('target', {
      nextSeq: () => 1,
      send: async (event) => {
        targetFrames.push(event);
      },
    });
    const message = {
      id: 'delivered',
      role: 'user' as const,
      content: 'Continue',
      createdAt: 3,
      actor: null,
    };
    const deliveredQueue = { conversationId: 'source', messageId: 'queued' };
    hub.publishMessage('target', message, deliveredQueue);
    const event = { type: 'message', message, deliveredQueue };
    expect(targetFrames).toEqual([event]);
    expect(sourceFrames.at(-1)).toEqual({ ...event, conversationId: 'target' });
    expect(conversationStreamEventSchema.parse(sourceFrames.at(-1))).toEqual(sourceFrames.at(-1));
    const replay: object[] = [];
    hub.subscribe('source', {
      nextSeq: () => 1,
      send: async (frame) => {
        replay.push(frame);
      },
    });
    expect(replay).toEqual([
      { type: 'text_delta', text: 'Source reply' },
      { type: 'thinking_delta', text: 'Source thinking' },
    ]);
  });

  test('same-build delivery emits once and uncorrelated messages stay stream-local', () => {
    const hub = new ConversationStreamHub();
    const sourceFrames: object[] = [];
    const targetFrames: object[] = [];
    hub.subscribe('source', {
      nextSeq: () => 1,
      send: async (event) => {
        sourceFrames.push(event);
      },
    });
    hub.subscribe('target', {
      nextSeq: () => 1,
      send: async (event) => {
        targetFrames.push(event);
      },
    });
    const message = {
      id: 'delivered',
      role: 'user' as const,
      content: 'Continue',
      createdAt: 3,
      actor: null,
    };
    const deliveredQueue = { conversationId: 'source', messageId: 'queued' };
    hub.publishMessage('source', message, deliveredQueue);
    expect(sourceFrames).toEqual([{ type: 'message', message, deliveredQueue }]);
    hub.publishMessage('target', message);
    hub.publishMessage('target', { ...message, role: 'assistant' }, deliveredQueue);
    expect(sourceFrames).toHaveLength(1);
    expect(targetFrames).toHaveLength(2);
  });
});

describe('SSE follow protocol and session registry', () => {
  test('a team publication encodes one shared payload for multiple subscribers', () => {
    const hub = new TeamStreamHub();
    const first = { send: vi.fn(async (_data: unknown) => {}), nextSeq: () => 1 };
    const second = { send: vi.fn(async (_data: unknown) => {}), nextSeq: () => 2 };
    hub.subscribe('team', first);
    hub.subscribe('team', second);
    const encode = vi.fn(() => ({ type: 'ping' }));
    hub.publish('team', () => ({ toJSON: encode }));
    expect(encode).toHaveBeenCalledTimes(1);
    const publication = { toJSON: encode, teamSeq: 1 };
    expect(first.send).toHaveBeenCalledWith(publication, '{"type":"ping"}');
    expect(second.send).toHaveBeenCalledWith(publication, '{"type":"ping"}');
  });

  test('a build publication includes its project even when the subscriber has not loaded the task', () => {
    const projectOfBuildTodo = vi.fn(() => 'project-a');
    const hub = new TeamStreamHub(projectOfBuildTodo);
    const send = vi.fn(async (_payload: object, _encoded: string) => {});
    hub.subscribe('team', { send });
    const build = {
      id: 'build-a',
      todoId: 'todo-a',
      withPlan: false,
      prevPhase: null,
      triggerSource: 'user',
      planDocId: null,
      errorMessage: null,
      prUrl: null,
      prNumber: null,
      diffHash: null,
      createdAt: 1,
    } as const;
    hub.publishBuildDoc('team', build);

    expect(projectOfBuildTodo).toHaveBeenCalledExactlyOnceWith('team', 'todo-a');
    const expected = { type: 'build', v: 1, doc: build, projectId: 'project-a', teamSeq: 1 };
    expect(send).toHaveBeenCalledWith(expected, JSON.stringify(expected));
  });

  test('an older revision cannot change an acknowledged set and close releases the attachment', () => {
    const sessions = new StreamSessionRegistry();
    const conversations = new ConversationStreamHub();
    const conn = { send: async (_data: unknown) => {}, nextSeq: () => 1 };
    const close = sessions.open('connection', { conn, teamId: 'team', deviceId: null });
    const session = sessions.get('connection');
    if (session === undefined) throw new Error('Missing session');
    expect(sessions.setConversations(session, ['new'], conversations, 2)).toBe(2);
    expect(sessions.setConversations(session, ['old'], conversations, 1)).toBe(2);
    expect(conversations.subscriberCount('new')).toBe(1);
    expect(conversations.subscriberCount('old')).toBe(0);
    close();
    expect(sessions.get('connection')).toBeUndefined();
    expect(conversations.subscriberCount('new')).toBe(0);
  });
});

describe('SSE hardening, buffering headers, and backpressure', () => {
  test.each([
    ['team stream', (teamId: string) => `/api/teams/${teamId}/stream`],
    ['conversation stream', () => '/api/conversations/conv-a/stream'],
  ])('the %s opts out of proxy buffering and transformation', async (_name, path) => {
    const s = bootServer({ pingIntervalMs: 60_000 });
    ownBuildConversation(s, 'conv-a');
    const headers = await headersOf(s.app, path(s.team.id));
    expect(headers.type).toContain('text/event-stream');
    expect(headers.buffering).toBe('no');
    expect(headers.cache).toBe('no-cache, no-transform');
  });

  test('stalled vs healthy consumer write queue and default cap', async () => {
    expect(SSE_MAX_PENDING_WRITES).toBe(4096);

    let overflows = 0;
    let written = 0;
    const stalled = new Promise<void>(() => {});
    const stalledConn = createSerialConnection(
      () => {
        written += 1;
        return stalled;
      },
      { maxPending: 3, onOverflow: () => (overflows += 1) },
    );
    for (let i = 0; i < 10; i++) void stalledConn.send({ n: i });
    await Promise.resolve();
    expect(overflows).toBe(1);
    expect(written).toBe(1);

    let okOverflows = 0;
    const seen: unknown[] = [];
    const healthyConn = createSerialConnection(
      async (payload) => {
        seen.push(payload);
      },
      { maxPending: 3, onOverflow: () => (okOverflows += 1) },
    );
    for (let i = 0; i < 50; i++) await healthyConn.send({ n: i });
    expect(okOverflows).toBe(0);
    expect(seen).toHaveLength(50);
  });

  test('no route file calls streamSSE directly and unread team stream drops subscription past cap', async () => {
    const dir = new URL('../src/', import.meta.url);
    const offenders = readdirSync(dir)
      .filter((name) => name.startsWith('routes') && name.endsWith('.ts'))
      .filter((name) => readFileSync(new URL(name, dir), 'utf8').includes('streamSSE('));
    expect(offenders).toEqual([]);

    const s = bootServer({ pingIntervalMs: 60_000 });
    const ctrl = new AbortController();
    const res = await s.app.request(`/api/teams/${s.team.id}/stream`, { signal: ctrl.signal });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(s.hub.subscriberCount(s.team.id)).toBe(1));
    for (let i = 0; i < SSE_MAX_PENDING_WRITES + 100; i++) {
      s.hub.publish(s.team.id, () => ({ type: 'ping' }));
    }
    await vi.waitFor(() => expect(s.hub.subscriberCount(s.team.id)).toBe(0));
    ctrl.abort();
  });
});
