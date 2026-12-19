import { describe, expect, test } from 'vitest';
import { mapChiefStream } from '../src/api/mappers.js';
import {
  createOutbox,
  type Deliver,
  type OutboxStore,
  type StoredOutboxEntry,
  unlandedItems,
} from '../src/coordinator/outbox.js';

function memoryStore(initial: StoredOutboxEntry[] = []): {
  store: OutboxStore;
  removed: string[];
  rows: () => StoredOutboxEntry[];
} {
  const map = new Map(initial.map((entry) => [entry.key, entry]));
  const removed: string[] = [];
  return {
    rows: () => [...map.values()],
    removed,
    store: {
      put: async (entry) => {
        map.set(entry.key, entry);
      },
      putIfPresent: async (entry) => {
        if (map.has(entry.key)) map.set(entry.key, entry);
      },
      remove: async (key) => {
        map.delete(key);
        removed.push(key);
      },
      load: async () => [...map.values()],
    },
  };
}

describe('outbox clientMessageId retirement on server load', () => {
  test('landKnown retires sending, sent, failed, and cross-build rollover entries', async () => {
    const { store, removed } = memoryStore();
    let seq = 0;
    const box = createOutbox({ now: () => 1000, mintKey: () => `key-${++seq}`, store });
    const hang: Deliver = () => new Promise(() => {});

    const sendingKey = box.enqueue(
      {
        scope: 'u/team',
        threadId: 'build-1',
        projectId: null,
        text: 'queued before reload',
        task: { todoId: 'todo-1', mode: 'queue' },
      },
      hang,
    );
    const failedKey = box.enqueue(
      {
        scope: 'u/team',
        threadId: 'build-old',
        projectId: null,
        text: 'failed locally but committed remotely',
        task: { todoId: 'todo-2', mode: 'reply' },
      },
      async () => {
        throw new Error('dropped response');
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(box.entries().find((e) => e.key === failedKey)?.state).toBe('failed');

    const knownClientIds = new Map([
      [sendingKey, 'q-1'],
      [failedKey, 'msg-rollover'],
    ]);

    box.landKnown(knownClientIds);
    expect(box.sentKey('q-1')).toBe(sendingKey);
    expect(box.sentKey('msg-rollover')).toBe(failedKey);

    box.settle('build-1', new Set(['q-1']), (e) => e.task?.todoId === 'todo-1');
    box.settle('build-new', new Set(['msg-rollover']), (e) => e.task?.todoId === 'todo-2');
    expect(box.entries()).toEqual([]);
    expect(removed).toContain(sendingKey);
    expect(removed).toContain(failedKey);
  });

  test('unlandedItems suppresses Coordinator duplicates and mappers preserve clientMessageId outboxKey', () => {
    const box = createOutbox({ now: () => 1000, mintKey: () => 'cm-chief-1' });
    box.enqueue(
      { scope: 'u/team', threadId: 'chief-1', projectId: null, text: 'ping' },
      () => new Promise(() => {}),
    );
    const knownClientIds = new Map([['cm-chief-1', 'srv-chief-1']]);
    expect(
      unlandedItems(box.entries(), 'chief-1', new Set(), 'chief-1', null, knownClientIds),
    ).toEqual([]);

    const chiefItems = mapChiefStream([
      {
        id: 'srv-chief-1',
        role: 'user',
        content: 'ping',
        createdAt: 20,
        origin: 'user',
        clientMessageId: 'cm-chief-1',
      },
    ]);
    expect(chiefItems[0]).toMatchObject({
      kind: 'user',
      id: 'srv-chief-1',
      outboxKey: 'cm-chief-1',
    });
  });

});
