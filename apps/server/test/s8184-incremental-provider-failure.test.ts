import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import {
  recordWorkerProviderFailure,
  workerProviderFailureOf,
} from '../src/routes/oar-streams/provider-failure.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, machineToken, type TestServer } from './helpers.js';

describe('Issue #8184 G6.3 incremental provider failure fold & helper parity', () => {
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

  test('helper status transitions to rate_limited record provider failures and hold vendor accounts without readAll', async () => {
    const server = makeServer();
    const machineId = insertMachine(server, {
      name: 'helper-quota-box',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          codex: {
            activeAccountId: 'acct-helper-1',
            accounts: [
              { id: 'acct-helper-1', label: 'Primary', state: 'signed-in', paused: false },
              { id: 'acct-helper-2', label: 'Backup', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    const store = oarStreamStoreOf(server.ctx);
    const token = machineToken(server, machineId);
    const helperRow = await store.createSession({
      teamId: server.team.id,
      kind: 'helper',
      runtime: 'codex',
      machineId,
    });
    store.writeSessionMetadata(helperRow.id, {
      accountId: 'acct-helper-1',
      model: 'gpt-5.4',
    });
    await store.append({
      sessionId: helperRow.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'error',
          payload: {
            failure: 'quota',
            status: 429,
            message: 'usage limit reached',
            retryAfterMs: 120_000,
          },
        },
      ],
    });

    const readAllSpy = vi.spyOn(store, 'readAll');
    const recordFailureSpy = vi.spyOn(server.ctx.providerCredentialStateMachine, 'recordFailure');

    const res = await server.app.request(`/api/machine/oar/sessions/${helperRow.id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: helperRow.id,
        runEpoch: 1,
        status: 'rate_limited',
      }),
    });

    expect(res.status).toBe(200);
    expect(readAllSpy).not.toHaveBeenCalled();
    expect(recordFailureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex',
        failure: 'quota',
        accountId: 'acct-helper-1',
      }),
    );

    const updatedMachine = server.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    const held = updatedMachine?.capabilities?.accounts?.codex?.accounts?.find(
      (a) => a.id === 'acct-helper-1',
    );
    expect(held?.state === 'limited' || Object.keys(held?.groupHolds ?? {}).length > 0).toBe(true);
  });
});
