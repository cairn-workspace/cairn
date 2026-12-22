import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installQueryCachePersistence } from '../src/api/query-persist.js';

const MINUTE = 60_000;

function countingStorage() {
  const writes: string[] = [];
  const storage = {
    length: 0,
    clear: () => {},
    getItem: () => null,
    key: () => null,
    removeItem: () => {},
    setItem: (_key: string, value: string) => {
      writes.push(value);
    },
  } as Storage;
  return { storage, writes };
}

let stop = () => {};
beforeEach(() => vi.useFakeTimers({ now: 1_790_000_000_000 }));
afterEach(() => {
  stop();
  vi.useRealTimers();
});

test('refetching the same answer for ten minutes saves it once', () => {
  const { storage, writes } = countingStorage();
  const client = new QueryClient();
  stop = installQueryCachePersistence(client, { buster: 'v1', storage });
  for (let tick = 0; tick < 200; tick += 1) {
    client.setQueryData(['todos'], [{ id: 't1', title: 'same' }]);
    vi.advanceTimersByTime(3_000);
  }
  expect(writes).toHaveLength(1);
});

test('answers that keep changing are saved at most about once a minute, ending with the latest', () => {
  const { storage, writes } = countingStorage();
  const client = new QueryClient();
  stop = installQueryCachePersistence(client, { buster: 'v1', storage });
  for (let tick = 0; tick < 200; tick += 1) {
    client.setQueryData(['todos'], [{ id: 't1', title: `step ${tick}` }]);
    vi.advanceTimersByTime(3_000);
  }
  vi.advanceTimersByTime(2 * MINUTE);
  expect(writes.length).toBeLessThanOrEqual(12);
  expect(writes.at(-1)).toContain('step 199');
});

test('the first copy is saved within seconds of opening the page', () => {
  const { storage, writes } = countingStorage();
  const client = new QueryClient();
  stop = installQueryCachePersistence(client, { buster: 'v1', storage });
  client.setQueryData(['todos'], ['first']);
  vi.advanceTimersByTime(4_000);
  expect(writes).toHaveLength(1);
});

test('an unchanged answer is saved again before its copy is too old to restore', () => {
  const { storage, writes } = countingStorage();
  const client = new QueryClient();
  stop = installQueryCachePersistence(client, { buster: 'v1', storage });
  for (let hour = 0; hour < 26; hour += 1) {
    client.setQueryData(['todos'], [{ id: 't1', title: 'same' }]);
    vi.advanceTimersByTime(60 * MINUTE);
  }
  expect(writes.length).toBeGreaterThan(1);
});

test('removing a saved query saves again without it', () => {
  const { storage, writes } = countingStorage();
  const client = new QueryClient();
  stop = installQueryCachePersistence(client, { buster: 'v1', storage });
  client.setQueryData(['todos'], ['kept']);
  client.setQueryData(['prs'], ['gone']);
  vi.advanceTimersByTime(2 * MINUTE);
  client.removeQueries({ queryKey: ['prs'] });
  vi.advanceTimersByTime(2 * MINUTE);
  expect(writes).toHaveLength(2);
  expect(writes[1]).not.toContain('gone');
});
