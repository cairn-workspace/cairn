import { EMPTY_STREAM_SUMMARY, foldStreamSummary, type OarSession, type StreamRecord } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  listOarSessions,
  OarApiError,
  readOarSessionRecords,
  sendOarWorkerInput,
} from '../src/oar/api.js';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  } as unknown as Response;
}

function session(id = 'session-1'): OarSession {
  return {
    id,
    teamId: 'team-1',
    kind: 'worker',
    runtime: 'antigravity',
    runtimeSessionId: null,
    machineId: 'machine-1',
    status: 'active',
    runEpoch: 1,
    nextGlobalSeq: 2,
    epochCursors: { '1': 0 },
    checkpointEveryRecords: 100,
    disposeAfterIdleMs: null,
    createdAt: 10,
    updatedAt: 20,
    closedAt: null,
  };
}

function record(globalSeq: number): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text: `record ${globalSeq}` },
  };
}

describe('OAR typed API client', () => {
  it('lists sessions with typed filters and parses the shared response schema', async () => {
    const body = { sessions: [session()] };
    const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => jsonResponse(200, body));

    const result = await listOarSessions({ kind: 'worker', status: 'active', limit: 25 }, fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/sessions?kind=worker&status=active&limit=25',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(result).toEqual(body);
  });

  it('reads record windows with an encoded session id and typed paging parameters', async () => {
    const body = {
      sessionId: 'session/1?',
      records: [record(8)],
      checkpoint: null,
      latestGlobalSeq: 8,
      nextBeforeSeq: null,
      summary: foldStreamSummary(EMPTY_STREAM_SUMMARY, [record(8)]),
    };
    const fetcher = vi.fn(async (_path: string, _init?: RequestInit) => jsonResponse(200, body));

    const result = await readOarSessionRecords(
      'session/1?',
      { viewKind: 'worker', afterSeq: 7, limit: 50 },
      fetcher,
    );

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/sessions/session%2F1%3F/records?viewKind=worker&afterSeq=7&limit=50',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(result.records).toHaveLength(1);
    expect(result.latestGlobalSeq).toBe(8);
  });

  it('rejects malformed successful responses instead of returning untyped data', async () => {
    const fetcher = vi.fn(async () => jsonResponse(200, { sessions: [{ id: 'broken' }] }));

    await expect(listOarSessions({}, fetcher)).rejects.toThrow();
  });

  it('raises a narrow API error with status and server message for failed responses', async () => {
    const fetcher = vi.fn(async () => jsonResponse(404, { error: 'OAR session missing' }));

    const error = await readOarSessionRecords(
      'missing',
      { viewKind: 'worker', afterSeq: 0 },
      fetcher,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OarApiError);
    expect((error as OarApiError).status).toBe(404);
    expect((error as OarApiError).message).toBe('OAR session missing');
  });

  it('posts worker input with a clientMessageId to the encoded session input path', async () => {
    const fetcher = vi.fn(async (_path: string, _init?: RequestInit) =>
      jsonResponse(200, { ok: true }),
    );

    const result = await sendOarWorkerInput(
      'session/1?',
      { text: 'Continue with the tests', clientMessageId: 'client-1' },
      fetcher,
    );

    expect(fetcher).toHaveBeenCalledWith(
      '/api/oar/sessions/session%2F1%3F/input',
      expect.objectContaining({
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Continue with the tests', clientMessageId: 'client-1' }),
      }),
    );
    expect(result).toEqual({ ok: true });
  });
});
