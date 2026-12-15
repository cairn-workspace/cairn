import { and, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { chiefMessage, coordinatorInput } from '../src/db/schema.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

interface Sent {
  thread: { id: string };
  message: { id: string; content: string };
}

const entryPoints = [
  ['POST /chief/threads', () => `/api/teams/${H.teamId}/chief/threads`],
  ['POST /conversations/:chiefThread/messages', () => `/api/conversations/${H.threadId}/messages`],
] as const;

function userMessages() {
  return H.s.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, H.threadId), eq(chiefMessage.role, 'user')))
    .all();
}

function chiefTurns() {
  return H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .all();
}

async function post(url: string, body: Record<string, unknown>) {
  const res = await req(H.s.app, 'POST', url, body);
  return { status: res.status, body: (await res.json()) as Sent };
}

describe.each(entryPoints)('%s with a client message id', (_name, urlOf) => {
  test('the same key twice is one message and one turn with the original response', async () => {
    const first = await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    const second = await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.message).toEqual(first.body.message);
    expect(second.body.thread.id).toBe(H.threadId);
    expect(userMessages()).toHaveLength(1);
    expect(chiefTurns()).toHaveLength(1);
  });

  test('different keys are two messages and two turns', async () => {
    await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    await post(urlOf(), { content: 'hello', clientMessageId: 'key-2' });
    expect(userMessages()).toHaveLength(2);
    expect(chiefTurns()).toHaveLength(2);
  });

  test('a missing clientMessageId is rejected and writes nothing', async () => {
    const res = await H.s.app.request(urlOf(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cairn-raw-send': '1' },
      body: JSON.stringify({ content: 'hello' }),
    });
    expect(res.status).toBe(400);
    expect(userMessages()).toEqual([]);
    expect(chiefTurns()).toEqual([]);
  });

  test('a key reused with different content returns the ORIGINAL response and stores nothing new', async () => {
    const first = await post(urlOf(), { content: 'original text', clientMessageId: 'key-1' });
    const second = await post(urlOf(), { content: 'edited text', clientMessageId: 'key-1' });
    expect(second.body.message.id).toBe(first.body.message.id);
    expect(second.body.message.content).toBe('original text');
    expect(userMessages().map((row) => row.content)).toEqual(['original text']);
  });

  test('the stream event for the stored message names the client key', async () => {
    const events: { type?: string; message?: { id?: string }; clientMessageId?: string }[] = [];
    H.s.convHub.subscribe(H.threadId, {
      nextSeq: () => 1,
      send: (payload: object) => {
        events.push(payload);
        return Promise.resolve();
      },
    });
    const sent = await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    const event = events.find(
      (candidate) => candidate.type === 'message' && candidate.message?.id === sent.body.message.id,
    );
    expect(event?.clientMessageId).toBe('key-1');
  });

  test('a replay publishes no second conversation event', async () => {
    const publish = vi.spyOn(H.s.convHub, 'publishMessage');
    await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    const afterFirst = publish.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    expect(publish.mock.calls).toHaveLength(afterFirst);
  });

  test('a failed first attempt leaves no ledger row, so the retry with the same key succeeds', async () => {
    const failWrite = vi.spyOn(H.s.db, 'update').mockImplementationOnce(() => {
      throw new Error('db write failed');
    });
    const failed = await req(H.s.app, 'POST', urlOf(), {
      content: 'hello',
      clientMessageId: 'key-1',
    });
    expect(failed.status).not.toBe(201);
    expect(userMessages()).toHaveLength(0);
    expect(chiefTurns()).toHaveLength(0);
    failWrite.mockRestore();
    const retry = await post(urlOf(), { content: 'hello', clientMessageId: 'key-1' });
    expect(retry.status).toBe(201);
    expect(userMessages()).toHaveLength(1);
    expect(chiefTurns()).toHaveLength(1);
  });
});

describe('a replay while the original turn is already running', () => {
  test('replays the stored response without adding a second turn', async () => {
    await post(`/api/teams/${H.teamId}/chief/threads`, { content: 'earlier' });
    const [running] = chiefTurns();
    H.s.db
      .update(coordinatorInput)
      .set({ state: 'consumed', entryId: 'entry-1' })
      .where(eq(coordinatorInput.id, running?.id ?? ''))
      .run();
    const body = { content: 'steer me once', clientMessageId: 'key-1' };
    await post(`/api/teams/${H.teamId}/chief/threads`, body);
    const steered = chiefTurns().at(-1);
    expect(steered?.content).toBe('steer me once');
    await post(`/api/teams/${H.teamId}/chief/threads`, body);
    expect(chiefTurns()).toHaveLength(2);
    expect(chiefTurns().at(-1)).toEqual(steered);
  });
});
