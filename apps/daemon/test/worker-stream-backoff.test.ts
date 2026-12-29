import { getEventListeners } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import {
  type OarWorkerMachineStreamClient,
  startOarWorkerMachineStream,
} from '../src/runtime/oar/worker-stream.js';

function createBaseClient(
  stream: OarWorkerMachineStreamClient['stream'],
): OarWorkerMachineStreamClient {
  return {
    stream,
    appendOarSessionRecords: async () => ({
      sessionId: 's-1',
      runEpoch: 1,
      accepted: 0,
      duplicates: 0,
      lastGlobalSeq: 0,
    }),
    reportOarSessionStatus: async () => ({ ok: true, sessionId: 's-1', runEpoch: 1 }),
  };
}

describe('worker-stream reconnect backoff', () => {
  test('resets backoff when stream throws after staying connected at least 5 seconds', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let attempt = 0;

    const client = createBaseClient(async (_signal, _onEvent, onConnected) => {
      attempt += 1;
      if (attempt === 1 || attempt === 2) {
        throw new Error('connect ECONNREFUSED');
      }
      if (attempt === 3) {
        onConnected?.();
        now += 6_000;
        throw new TypeError('terminated');
      }
      controller.abort();
    });

    try {
      const handle = startOarWorkerMachineStream({
        client,
        signal: controller.signal,
        initialBackoffMs: 1_000,
        maxBackoffMs: 30_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await handle.done;
    } finally {
      nowSpy.mockRestore();
    }

    expect(sleeps).toEqual([1_000, 2_000, 1_000]);
  });

  test('resets backoff when stream throws after receiving an event', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let attempt = 0;

    const client = createBaseClient(async (_signal, onEvent, onConnected) => {
      attempt += 1;
      if (attempt === 1 || attempt === 2) {
        throw new Error('connect ECONNREFUSED');
      }
      if (attempt === 3) {
        onConnected?.();
        onEvent({ type: 'oar.worker.abort', sessionId: 's-1', runEpoch: 1 });
        throw new Error('socket hang up');
      }
      controller.abort();
    });

    const handle = startOarWorkerMachineStream({
      client,
      signal: controller.signal,
      initialBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await handle.done;

    expect(sleeps).toEqual([1_000, 2_000, 1_000]);
  });

  test('keeps escalating backoff on rapid connect-and-throw loops without events', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let now = 2_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let attempt = 0;

    const client = createBaseClient(async (_signal, _onEvent, onConnected) => {
      attempt += 1;
      if (attempt <= 3) {
        onConnected?.();
        now += 500;
        throw new Error('ECONNRESET');
      }
      controller.abort();
    });

    try {
      const handle = startOarWorkerMachineStream({
        client,
        signal: controller.signal,
        initialBackoffMs: 1_000,
        maxBackoffMs: 30_000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await handle.done;
    } finally {
      nowSpy.mockRestore();
    }

    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
  });

  test('removes abort listeners after each reconnect backoff sleep without leaking', async () => {
    const controller = new AbortController();
    let attempt = 0;
    let maxListeners = 0;

    const client = createBaseClient(async (streamSignal) => {
      attempt += 1;
      maxListeners = Math.max(maxListeners, getEventListeners(streamSignal, 'abort').length);
      if (attempt <= 20) {
        throw new Error('connect ECONNREFUSED');
      }
      controller.abort();
    });

    const handle = startOarWorkerMachineStream({
      client,
      signal: controller.signal,
      initialBackoffMs: 1,
      maxBackoffMs: 4,
      sleep: async () => {},
    });
    await handle.done;

    expect(attempt).toBe(21);
    expect(maxListeners).toBe(0);
  });
});
