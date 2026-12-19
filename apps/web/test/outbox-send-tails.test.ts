import { afterEach, expect, test, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { EN } from '../src/i18n/en.js';
import { describeError } from '../src/lib/error-copy.js';
import { createProductQueryClient } from '../src/api/provider.js';
import { createOutbox, hasPendingSend } from '../src/coordinator/outbox.js';
import { translate } from '../src/i18n/translate.js';

const zh = (source: string) => translate('zh', EN, source);

const refusals = {
  'queued-message-cancelled': '这条消息已从队列删除，没有再次发送。',
  'task-archived': '这个任务已归档。取消归档后才能继续。',
  'task-closed': '这个任务已关闭，消息没有发出。',
};

test.each(Object.entries(refusals))('the %s refusal is explained in Chinese', (reason, copy) => {
  expect(describeError(new ApiError(409, 'Unarchive to continue', reason), zh)).toBe(copy);
});

const reply = {
  scope: 'u/team',
  threadId: 'build-1',
  projectId: null,
  text: 'say it once',
  task: { todoId: 'todo-1', mode: 'queue' as const },
};

const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

async function failedWith(error: Error) {
  let minted = 0;
  const box = createOutbox({ mintKey: () => `key-${++minted}` });
  const key = box.enqueue(reply, () => Promise.reject(error));
  await wait();
  return { box, key };
}

const nothing = () => new Promise<never>(() => {});

test('text handed back after the message was removed from the queue is sent as a new message', async () => {
  const { box, key } = await failedWith(
    new ApiError(409, 'Queued message was removed', 'queued-message-cancelled'),
  );
  box.discard(key);
  expect(box.enqueue(reply, nothing)).not.toBe(key);
});

test('a saved failed task reply holds back the app update until it is dealt with', async () => {
  const { box, key } = await failedWith(new Error('offline'));
  expect(hasPendingSend(box.entries())).toBe(true);
  box.discard(key);
  expect(hasPendingSend(box.entries())).toBe(false);
});

afterEach(() => {
  vi.useRealTimers();
});

const savedRow = {
  key: 'saved',
  scope: 'u/team',
  owner: 'a-closed-page',
  threadId: 'build-1',
  projectId: null,
  text: 'say it once',
  task: reply.task,
  createdAt: Date.now(),
};

async function restoredFrom(row: typeof savedRow & { state: 'failed' | 'sending' }) {
  const box = createOutbox({
    store: {
      put: async () => {},
      putIfPresent: async () => {},
      remove: async () => {},
      load: async () => [row],
    },
  });
  await box.resume('u/team', nothing);
  return box;
}

test('a failed reply restored from an earlier page load does not hold back the app update', async () => {
  const box = await restoredFrom({ ...savedRow, state: 'failed' });
  expect(box.entries()).toHaveLength(1);
  expect(hasPendingSend(box.entries())).toBe(false);
});

test('a reply that is first reported as failed after a reload holds back the app update', async () => {
  const box = await restoredFrom({ ...savedRow, createdAt: 0, state: 'sending' });
  expect(hasPendingSend(box.entries())).toBe(true);
});

test('a failed reply seen in a task that cannot take it back releases the app update', async () => {
  const { box, key } = await failedWith(new Error('offline'));
  box.acknowledge(key);
  expect(box.entries()).toHaveLength(1);
  expect(hasPendingSend(box.entries())).toBe(false);
});
