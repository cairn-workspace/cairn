import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamRecord } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  recordWorkerProviderFailure,
  workerProviderFailureOf,
} from '../src/routes/oar-streams/provider-failure.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, type TestServer } from './helpers.js';

describe('Issue #8184 G6.3 incremental provider failure fold', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function makeServer(): TestServer {
    const server = bootServer();
    cleanups.push(() => server.dispose());
    return server;
  }

  test('OarStreamStore incrementally folds providerFailure and latestErrorPayload across appends and cold reloads', async () => {
    const server = makeServer();
    const streamsDir = mkdtempSync(join(tmpdir(), 'cairn-s8184-fold-'));
    cleanups.push(() => rmSync(streamsDir, { recursive: true, force: true }));

    const store = new OarStreamStore({ db: server.db, streamsDir });
    const sessionRow = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'codex',
    });

    expect(store.readProviderFailurePayload(sessionRow.id)).toBeNull();
    expect(store.readLatestErrorPayload(sessionRow.id)).toEqual({});

    await store.append({
      sessionId: sessionRow.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 1000,
          kind: 'error',
          payload: { message: 'subagent noise', agentPath: ['child-1'] },
        },
        {
          oarSeq: 1,
          at: 1001,
          kind: 'error',
          payload: { event: 'exited', message: 'teardown noise' },
        },
        {
          oarSeq: 2,
          at: 1002,
          kind: 'error',
          payload: { failure: 'auth', credential: 'rejected', message: 'invalid api key' },
        },
        {
          oarSeq: 3,
          at: 1003,
          kind: 'error',
          payload: { message: 'trailing fallback error' },
        },
      ],
    });

    const allRecords: StreamRecord[] = store.readAll(sessionRow.id);
    expect(store.readProviderFailurePayload(sessionRow.id)).toEqual({
      failure: 'auth',
      credential: 'rejected',
      message: 'invalid api key',
    });
    expect(workerProviderFailureOf(allRecords)?.failure).toBe('auth');
    expect(store.readLatestErrorPayload(sessionRow.id)).toEqual({
      message: 'trailing fallback error',
    });

    await store.append({
      sessionId: sessionRow.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 4,
          at: 1004,
          kind: 'lifecycle',
          payload: { event: 'turn_ended', outcome: 'completed' },
        },
        {
          oarSeq: 5,
          at: 1005,
          kind: 'error',
          payload: { message: 'post-turn fallback failure' },
        },
      ],
    });

    const updatedRecords = store.readAll(sessionRow.id);
    expect(store.readProviderFailurePayload(sessionRow.id)).toEqual({
      message: 'post-turn fallback failure',
    });
    expect(workerProviderFailureOf(updatedRecords)?.reason).toBe('post-turn fallback failure');

    const coldStore = new OarStreamStore({ db: server.db, streamsDir });
    expect(coldStore.readProviderFailurePayload(sessionRow.id)).toEqual({
      message: 'post-turn fallback failure',
    });
    expect(coldStore.readLatestErrorPayload(sessionRow.id)).toEqual({
      message: 'post-turn fallback failure',
    });
  });

  test('recordWorkerProviderFailure uses incremental OarStreamStore projection without calling readAll', async () => {
    const server = makeServer();
    const store = oarStreamStoreOf(server.ctx);
    const workerRow = await store.createSession({
      teamId: server.team.id,
      kind: 'worker',
      runtime: 'codex',
    });
    await store.append({
      sessionId: workerRow.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: 2000,
          kind: 'error',
          payload: {
            failure: 'quota',
            status: 429,
            message: 'rate limit exceeded',
            retryAfterMs: 60_000,
          },
        },
      ],
    });

    const readAllSpy = vi.spyOn(store, 'readAll');
    const recordFailureSpy = vi.spyOn(server.ctx.providerCredentialStateMachine, 'recordFailure');

    recordWorkerProviderFailure(server.ctx, { ...workerRow, status: 'rate_limited' });

    expect(readAllSpy).not.toHaveBeenCalled();
    expect(recordFailureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex',
        failure: 'quota',
        status: 429,
      }),
    );
  });
});
