import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  coordinatorStreamItems,
  coordinatorThreadRecordsPath,
  fetchCoordinatorThreadStreamPage,
} from '../src/oar/coordinator-stream-client.js';
import { oarWorkerSessionPath } from '../src/oar/session-link.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  } as unknown as Response;
}

function record(globalSeq: number, overrides: Partial<StreamRecord> = {}): StreamRecord {
  return {
    sessionId: 'thread-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text: `record ${globalSeq}` },
    ...overrides,
  };
}

describe('coordinator stream client', () => {
  it('fetches the encoded thread records path and parses every record with the shared schema', async () => {
    const body = { threadId: 'thread/1?', records: [record(1), record(2)] };
    const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => jsonResponse(200, body));

    const { records } = await fetchCoordinatorThreadStreamPage('thread/1?', {}, fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/coordinator/threads/thread%2F1%3F/records',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(records.map((item) => item.globalSeq)).toEqual([1, 2]);
    expect(coordinatorThreadRecordsPath('thread-1')).toBe(
      '/api/oar/coordinator/threads/thread-1/records',
    );
  });

  it('pages backward with beforeSeq and limit and exposes the next older seq', async () => {
    const body = {
      threadId: 'thread-1',
      records: [record(2), record(3)],
      hasMore: true,
      latestGlobalSeq: 8,
    };
    const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => jsonResponse(200, body));

    const page = await fetchCoordinatorThreadStreamPage('thread-1', { beforeSeq: 4, limit: 2 }, fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/coordinator/threads/thread-1/records?beforeSeq=4&limit=2',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(page.records.map((item) => item.globalSeq)).toEqual([2, 3]);
    expect(page.items.map((item) => item.kind)).toEqual(['assistant', 'assistant']);
    expect(page.hasMore).toBe(true);
    expect(page.nextBeforeSeq).toBe(2);
  });

  it('reports no older page when the server says the history is complete', async () => {
    const body = { threadId: 'thread-1', records: [record(1), record(2)], hasMore: false };
    const fetcher = vi.fn(async () => jsonResponse(200, body));

    const page = await fetchCoordinatorThreadStreamPage('thread-1', { beforeSeq: 3 }, fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/coordinator/threads/thread-1/records?beforeSeq=3',
      expect.anything(),
    );
    expect(page.hasMore).toBe(false);
    expect(page.nextBeforeSeq).toBeNull();
  });

  it('rejects a response containing a record that fails streamRecordSchema', async () => {
    const body = {
      threadId: 'thread-1',
      records: [record(1), { ...record(2), globalSeq: 0 }],
    };
    const fetcher = vi.fn(async () => jsonResponse(200, body));

    await expect(fetchCoordinatorThreadStreamPage('thread-1', {}, fetcher)).rejects.toThrow(
      'Malformed Coordinator stream record',
    );
  });

  it('rejects a response that is not a coordinator records envelope', async () => {
    const fetcher = vi.fn(async () => jsonResponse(200, { threadId: 'thread-1', records: null }));

    await expect(fetchCoordinatorThreadStreamPage('thread-1', {}, fetcher)).rejects.toThrow(
      'Malformed Coordinator stream response',
    );
  });

  it('maps records to display items through the shared worker display pipeline', async () => {
    const body = {
      threadId: 'thread-1',
      records: [
        record(1, { kind: 'user', payload: { text: '继续' } }),
        record(2, { kind: 'assistant', payload: { text: '先查仓库。' } }),
        record(3, {
          kind: 'tool',
          payload: { name: 'read_file', input: { path: 'a.ts' }, output: 'ok', result: 'ok' },
        }),
      ],
    };
    const fetcher = vi.fn(async () => jsonResponse(200, body));

    const { items } = await fetchCoordinatorThreadStreamPage('thread-1', {}, fetcher);

    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'tool']);
    expect(items[0]).toMatchObject({ kind: 'user', markdown: '继续', sessionId: 'thread-1' });
    expect(items[1]).toMatchObject({ kind: 'assistant', markdown: '先查仓库。' });
    expect(items[2]).toMatchObject({ kind: 'tool', name: 'read_file', status: 'done' });
  });

  it('projects a record list with the exact same function workers use', () => {
    const records = [record(1, { kind: 'user', payload: { text: '继续' } })];

    expect(coordinatorStreamItems(records)).toEqual(records.map(displayItemOfStreamRecord));
  });
});

describe('OAR worker session link', () => {
  it('encodes ids through the worker session route', () => {
    const sessionId = 'session/with space?';
    const path = oarWorkerSessionPath(sessionId);

    expect(path).toBe('/oar/sessions/session%2Fwith%20space%3F');
  });

  it('refuses to build a link for a blank session id', () => {
    expect(() => oarWorkerSessionPath('   ')).toThrow();
  });
});
