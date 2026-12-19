import { afterEach, expect, test, vi } from 'vitest';
import {
  createOutbox,
  type Deliver,
  type OutboxEntry,
  type OutboxStore,
  type StoredOutboxEntry,
} from '../src/coordinator/outbox.js';

const MINUTE = 60_000;
const NOW = 100 * MINUTE;

function memoryStore(initial: StoredOutboxEntry[] = []) {
  const rows = new Map(initial.map((row) => [row.key, row]));
  const store: OutboxStore = {
    put: async (row) => void rows.set(row.key, row),
    putIfPresent: async (row) => {
      if (rows.has(row.key)) rows.set(row.key, row);
    },
    remove: async (key) => void rows.delete(key),
    load: async () => [...rows.values()],
  };
  return { rows, store };
}

function gate() {
  const calls: {
    entry: OutboxEntry;
    signal: AbortSignal | undefined;
    resolve: (threadId: string) => void;
  }[] = [];
  const deliver: Deliver = (entry, signal) =>
    new Promise((resolve) => {
      calls.push({
        entry,
        signal,
        resolve: (threadId) => resolve({ threadId, messageId: null }),
      });
    });
  return { calls, deliver, texts: () => calls.map((call) => call.entry.text) };
}

function page(store: OutboxStore, id: string, sendTimeoutMs?: number) {
  let minted = 0;
  return createOutbox({
    now: () => NOW,
    mintKey: () => `${id}-${++minted}`,
    store,
    owner: { id, live: async () => new Set<string>() },
    ...(sendTimeoutMs !== undefined ? { sendTimeoutMs } : {}),
  });
}

const send = (threadId: string | null, text: string) => ({
  scope: 'u/team',
  threadId,
  projectId: null,
  text,
});

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

test.each(['reply', 'queue', 'stop-and-send'] as const)(
  'a %s send that is still hanging when the page reloads is sent again with the same key and mode',
  async (mode) => {
    const mem = memoryStore();
    const first = page(mem.store, 'a');
    first.enqueue(
      { ...send('build-1', 'keep me'), task: { todoId: 'todo-1', mode } },
      gate().deliver,
    );
    await wait();

    const next = gate();
    void page(mem.store, 'b').resume('u/team', next.deliver);
    await wait(5);

    expect(next.calls.map((call) => call.entry)).toMatchObject([
      { key: 'a-1', text: 'keep me', threadId: 'build-1', task: { todoId: 'todo-1', mode } },
    ]);
  },
);

test('a send older than 10 minutes is not sent again by itself and comes back as unsent', async () => {
  const mem = memoryStore([
    {
      key: 'old',
      scope: 'u/team',
      owner: 'gone',
      threadId: 't1',
      projectId: null,
      text: 'from this morning',
      state: 'sending',
      createdAt: NOW - 11 * MINUTE,
    },
  ]);
  const box = page(mem.store, 'b');
  const next = gate();
  const failed: string[] = [];
  void box.resume('u/team', next.deliver, { onFailed: (entry) => failed.push(entry.text) });
  await wait(5);

  expect(next.calls).toHaveLength(0);
  expect(box.entries()).toMatchObject([{ text: 'from this morning', state: 'failed' }]);
  expect(mem.rows.get('old')?.state).toBe('failed');
  expect(failed).toEqual([]);
});

test('a hung send does not delay a send in another conversation', async () => {
  const box = page(memoryStore().store, 'a');
  const { deliver, texts } = gate();
  box.enqueue(send('t1', 'hangs'), deliver);
  box.enqueue(send('t2', 'goes out'), deliver);
  await wait(5);
  expect(texts()).toEqual(['hangs', 'goes out']);
});

test('a new conversation keeps its order once it has an id', async () => {
  const box = page(memoryStore().store, 'a');
  const { calls, deliver, texts } = gate();
  box.enqueue(send(null, 'one'), deliver);
  box.enqueue(send(null, 'two'), deliver);
  await wait(5);
  calls[0]?.resolve('t-new');
  await wait(5);
  box.enqueue(send('t-new', 'three'), deliver);
  await wait(5);
  expect(texts()).toEqual(['one', 'two']);
  calls[1]?.resolve('t-new');
  await wait(5);
  expect(texts()).toEqual(['one', 'two', 'three']);
});

test('a send with no reply is aborted and resent under its key before the next one in the conversation goes out', async () => {
  const box = createOutbox({
    now: () => NOW,
    mintKey: (() => {
      let minted = 0;
      return () => `a-${++minted}`;
    })(),
    sendTimeoutMs: 20,
    retryBaseMs: 1,
  });
  const { calls, deliver, texts } = gate();
  const failures: unknown[] = [];
  box.enqueue(send('t1', 'hangs'), deliver, { onFailed: (_entry, error) => failures.push(error) });
  box.enqueue(send('t1', 'next'), deliver);
  await vi.waitFor(() => {
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.at(-1)?.signal?.aborted).not.toBe(true);
  });

  expect(calls[0]?.signal?.aborted).toBe(true);
  expect(box.entries()[0]).toMatchObject({ state: 'sending' });
  expect(failures).toEqual([]);
  expect(new Set(texts())).toEqual(new Set(['hangs']));
  expect(new Set(calls.map((call) => call.entry.key))).toEqual(new Set(['a-1']));
  calls.at(-1)?.resolve('t1');
  await vi.waitFor(() => expect(texts()).toContain('next'));
  const firstNext = texts().indexOf('next');
  expect(new Set(texts().slice(0, firstNext))).toEqual(new Set(['hangs']));
  expect(new Set(texts().slice(firstNext))).toEqual(new Set(['next']));
});

test('a message that arrives after its timeout counts as sent', async () => {
  const mem = memoryStore();
  const box = page(mem.store, 'a', 10);
  box.enqueue(send('t1', 'slow'), gate().deliver);
  await wait(30);
  expect(box.entries()[0]?.state).toBe('sending');
  box.land('a-1', 'message-1');
  await wait();
  expect(box.entries()).toMatchObject([{ state: 'sent', messageId: 'message-1' }]);
  expect(mem.rows.size).toBe(0);
});

test('a failed send that is stored does not hold back an app update, an in-flight one does', async () => {
  const { hasPendingSend } = await import('../src/coordinator/outbox.js');
  const box = page(memoryStore().store, 'a');
  let refuse: () => void = () => {};
  box.enqueue(send('t1', 'refused'), () => new Promise((_resolve, reject) => {
    refuse = () => reject(new Error('refused'));
  }));
  await wait();
  expect(hasPendingSend(box.entries())).toBe(true);
  refuse();
  await vi.waitFor(() => expect(box.entries()[0]?.state).toBe('failed'));
  expect(hasPendingSend(box.entries())).toBe(false);
});

test('a failure already on record comes back as an unsent bubble without a new notice', async () => {
  const mem = memoryStore();
  const first = page(mem.store, 'a');
  first.enqueue(send('t1', 'refused for good'), async () => {
    throw new Error('refused');
  });
  await vi.waitFor(() => expect(mem.rows.get('a-1')?.state).toBe('failed'), { timeout: 5000 });
  const notices: string[] = [];
  const next = page(mem.store, 'b');
  await next.resume('u/team', gate().deliver, {
    onFailed: (entry) => notices.push(entry.text),
  });
  await wait();
  expect(next.entries()).toMatchObject([{ state: 'failed', text: 'refused for good' }]);
  expect(notices).toEqual([]);
});

test('a failed send that could not be stored holds back an app update', async () => {
  const { hasPendingSend } = await import('../src/coordinator/outbox.js');
  const broken: OutboxStore = {
    ...memoryStore().store,
    put: () => Promise.reject(new Error('quota')),
  };
  const box = page(broken, 'a');
  box.enqueue(send('t1', 'only in memory'), async () => {
    throw new Error('refused');
  });
  await vi.waitFor(() => expect(box.entries()[0]?.state).toBe('failed'), { timeout: 5000 });
  expect(hasPendingSend(box.entries())).toBe(true);
});
