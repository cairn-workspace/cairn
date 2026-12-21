import { describe, expect, test } from 'vitest';
import { MachineClient } from '../src/machine-client.js';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('MachineClient transient retry for idempotent OAR worker calls', () => {
  test('retries Connection closed and 503 on fetchOarWorkerCredential', async () => {
    let calls = 0;
    const delays: number[] = [];
    const client = new MachineClient({
      serverUrl: 'http://localhost:8787',
      getToken: () => 'tok-1',
      transientRetryDelaysMs: [10, 20, 40],
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) throw new Error('Connection closed');
        if (calls === 2) return json(503, { error: 'restarting' });
        return json(200, { env: {} });
      }) as typeof fetch,
    });

    const result = await client.fetchOarWorkerCredential({
      sessionId: 'sess-1',
      runEpoch: 1,
      requestId: 'cred-1',
    });

    expect(result).toEqual({ env: {} });
    expect(calls).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  test('retries transient fetch failed on reportOarWorkerControlResult and machineToolResult', async () => {
    let controlCalls = 0;
    let toolCalls = 0;
    const client = new MachineClient({
      serverUrl: 'http://localhost:8787',
      getToken: () => 'tok-1',
      transientRetryDelaysMs: [5, 10],
      sleep: async () => {},
      fetchImpl: (async (url: string | URL | Request) => {
        const href = String(url);
        if (href.includes('control-result')) {
          controlCalls += 1;
          if (controlCalls === 1) throw new TypeError('fetch failed');
          return json(200, { ok: true });
        }
        toolCalls += 1;
        if (toolCalls === 1) return json(502, { error: 'bad gateway' });
        return json(200, { ok: true });
      }) as typeof fetch,
    });

    await client.reportOarWorkerControlResult('sess-1', {
      requestId: 'ctrl-1',
      runEpoch: 1,
      ok: true,
    });
    await client.machineToolResult('req-1', {
      connectionId: 'conn-1',
      result: { ok: true, text: 'done' },
    });

    expect(controlCalls).toBe(2);
    expect(toolCalls).toBe(2);
  });

  test('does not retry 400 or aborted signal on fetchOarWorkerCredential', async () => {
    let calls = 0;
    const delays: number[] = [];
    const client = new MachineClient({
      serverUrl: 'http://localhost:8787',
      getToken: () => 'tok-1',
      transientRetryDelaysMs: [10, 20],
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchImpl: (async () => {
        calls += 1;
        return json(400, { error: 'bad request' });
      }) as typeof fetch,
    });

    await expect(
      client.fetchOarWorkerCredential({ sessionId: 'sess-1', runEpoch: 1, requestId: 'cred-2' }),
    ).rejects.toThrow('400');
    expect(calls).toBe(1);
    expect(delays).toEqual([]);

    const controller = new AbortController();
    controller.abort();
    let abortCalls = 0;
    const abortClient = new MachineClient({
      serverUrl: 'http://localhost:8787',
      getToken: () => 'tok-1',
      transientRetryDelaysMs: [10, 20],
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetchImpl: (async () => {
        abortCalls += 1;
        throw new Error('Connection closed');
      }) as typeof fetch,
    });

    await expect(
      abortClient.fetchOarWorkerCredential(
        { sessionId: 'sess-1', runEpoch: 1, requestId: 'cred-3' },
        controller.signal,
      ),
    ).rejects.toThrow('Connection closed');
    expect(abortCalls).toBe(1);
    expect(delays).toEqual([]);
  });
});
