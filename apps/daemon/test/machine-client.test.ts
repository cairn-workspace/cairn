import { describe, expect, test, vi } from 'vitest';
import { MachineApiError, MachineClient } from '../src/machine-client.js';

const ME = {
  id: 'm1',
  name: 'tw-dev',
  teamId: 'team-1',
  online: true,
  latestCliVersion: null,
  kind: 'local',
  enabledRuntimes: [],
};

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('MachineClient unauthorized retry handling', () => {
  test('retries 401 with refreshed token across bounded delays and stops on 200', async () => {
    let token = 'old-tok';
    const seenAuth: string[] = [];
    const sleeps: number[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenAuth.push(auth);
      if (seenAuth.length < 3) return json(401, { error: 'stale' });
      return json(200, ME);
    });
    const onUnauthorized = vi.fn(async () => {
      if (seenAuth.length >= 2) token = 'new-tok';
      return true;
    });

    const client = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => token,
      onUnauthorized,
      unauthorizedRetryDelaysMs: [10, 20, 30],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl,
    });

    const record = await client.me();
    expect(record.id).toBe('m1');
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([10, 20]);
    expect(seenAuth).toEqual(['Bearer old-tok', 'Bearer old-tok', 'Bearer new-tok']);
  });

  test('skips onUnauthorized when explicit bearer is supplied (enroll)', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => json(401, { error: 'bad api key' }));
    const onUnauthorized = vi.fn(async () => true);

    const client = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => 'tok',
      onUnauthorized,
      fetchImpl,
    });

    await expect(
      client.enroll({ apiKey: 'explicit-key', teamId: 'team-1', name: 'm1', hostKey: 'hk-1' }),
    ).rejects.toThrow(MachineApiError);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('throws 401 immediately without sleeping when onUnauthorized returns false or rejects', async () => {
    const sleep = vi.fn(async () => {});
    const clientFalse = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => 'tok',
      onUnauthorized: async () => false,
      sleep,
      fetchImpl: vi.fn(async () => json(401, { error: 'nope' })),
    });
    await expect(clientFalse.me()).rejects.toThrow('401');
    expect(sleep).not.toHaveBeenCalled();

    const clientReject = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => 'tok',
      onUnauthorized: async () => {
        throw new Error('refresh crashed');
      },
      sleep,
      fetchImpl: vi.fn(async () => json(401, { error: 'nope' })),
    });
    await expect(clientReject.me()).rejects.toThrow('401');
    expect(sleep).not.toHaveBeenCalled();
  });

  test('aborts 401 retry backoff cleanly when signal aborts', async () => {
    const controller = new AbortController();
    const fetchImpl: typeof fetch = vi.fn(async () => json(401, { error: 'unauthorized' }));
    const onUnauthorized = vi.fn(async () => {
      setTimeout(() => controller.abort(), 5);
      return true;
    });

    const client = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => 'tok',
      onUnauthorized,
      unauthorizedRetryDelaysMs: [5_000],
      fetchImpl,
    });

    await expect(client.presence({}, controller.signal)).rejects.toThrow('401');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('surfaces non-401 error after retry without continuing retry schedule', async () => {
    let calls = 0;
    const onUnauthorized = vi.fn(async () => true);
    const client = new MachineClient({
      serverUrl: 'http://server.test',
      getToken: () => 'tok',
      onUnauthorized,
      unauthorizedRetryDelaysMs: [0, 0, 0],
      sleep: async () => {},
      fetchImpl: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? json(401, { error: 'expired' }) : json(503, { error: 'down' });
      }),
    });

    await expect(client.me()).rejects.toThrow('503');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
  });
});
