import type { MachineStreamEvent } from '@cairn/shared';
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
        onEvent({ type: 'ping' } as unknown as MachineStreamEvent);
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
});
