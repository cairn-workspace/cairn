import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { ProviderCredentialStateMachine } from '../src/accounts/providers/provider-state-machine.js';
import {
  chief,
  chiefThread,
  providerCredentialState,
  provider as providerTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import { teamWideProviderQuotaCooldownUntil } from '../src/runtime/oar/worker-dispatch-runner-selection.js';
import { bootServer, insertMachine, machineToken, seedRoute, type TestServer } from './helpers.js';
import { openMemoryDb } from './test-db.js';

const OWNER_TOKEN = 'owner-token-provider-state-machine';
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function rowOf(db: ReturnType<typeof openMemoryDb>, provider: string, fingerprint: string) {
  return db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, provider),
        eq(providerCredentialState.credentialFingerprint, fingerprint),
      ),
    )
    .get();
}

async function waitForRow(
  db: ReturnType<typeof openMemoryDb>,
  provider: string,
  fingerprint: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const row = rowOf(db, provider, fingerprint);
    if (row !== undefined) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return rowOf(db, provider, fingerprint);
}

function seedChiefThread(s: TestServer, threadId = 'credential-thread-1'): string {
  const now = nowMs();
  const chiefId = 'chief-credential-1';
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  return threadId;
}

function seedCoordinatorProvider(s: TestServer, key: string): void {
  s.db
    .insert(providerTable)
    .values({
      id: `provider-${key}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: nowMs(),
      updatedAt: nowMs(),
    })
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
}

function failingCoordinatorRuntime(): Runtime {
  const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
  return {
    ...basePiRuntime,
    async installation(): Promise<AvailableInstallation> {
      return { kind: 'available', via: 'bundled' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      const sessionId = options.resume ?? 'fake-native-credential-1';
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const queryIdle = () => ({
        value: { kind: 'idle' as const },
        freshness: 'live' as const,
        seq: nextSeq,
      });
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq: nextSeq });
      const accepted = (seq: number): ControlOutcome => ({
        kind: 'accepted',
        seq,
        requestId: `req-${seq}`,
        request: {
          kind: 'request',
          id: `req-${seq}`,
          seq,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          direction: 'toRuntime',
          body: { kind: 'native', type: 'control', native: {} },
        },
        response: {
          kind: 'response',
          requestId: `req-${seq}`,
          seq,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { kind: 'answered', native: {} },
        },
      });
      return {
        id: sessionId,
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: false,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        events() {
          return () => {};
        },
        async prompt(): Promise<ControlOutcome> {
          const record: RawEvent = {
            kind: 'frame',
            seq: nextSeq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              type: 'turn_ended',
              native: {},
              events: [
                {
                  kind: 'turn_ended',
                  outcome: Object.assign(
                    {
                      kind: 'failed' as const,
                      failure: 'auth' as const,
                      credential: 'rejected' as const,
                      status: 403,
                      reason: 'TOS_VIOLATION: credential revoked',
                    },
                    { appealUrl: 'https://provider.example/appeal' },
                  ),
                },
              ],
            },
          };
          for (const observer of observers) observer(record);
          return accepted(nextSeq);
        },
        async queue(): Promise<ControlOutcome> {
          return accepted(nextSeq);
        },
        async abort(): Promise<ControlOutcome> {
          return accepted(nextSeq);
        },
        async deliver(_input: string, _options?: DeliverOptions): Promise<DeliverResult> {
          return { landed: 'steered', inputId: 'deliv', result: accepted(nextSeq) };
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: accepted(nextSeq) };
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq: nextSeq,
        }),
        contextUsage: queryNull,
        status: queryIdle,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {},
      };
    },
  };
}

async function dispatchWorker(
  s: TestServer,
  machineId: string,
  token: string,
  clientMessageId: string,
): Promise<{ sessionId: string; headers: Record<string, string> }> {
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const dispatched = await s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      machineId,
      prompt: 'Ship the export fix',
      cwd: '/tmp/credential-worker',
      clientMessageId,
    }),
  });
  expect(dispatched.status).toBe(200);
  const worker = (await dispatched.json()) as { workerSessionId: string };
  return {
    sessionId: worker.workerSessionId,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
  };
}

async function appendWorkerRecords(
  s: TestServer,
  sessionId: string,
  headers: Record<string, string>,
  records: Array<{ oarSeq: number; at: number; kind: string; payload: Record<string, unknown> }>,
): Promise<void> {
  const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionId, runEpoch: 1, records }),
  });
  expect(appended.status).toBe(200);
}

describe('provider credential state machine', () => {
  test('latches a terminal credential across secondary model_not_found failures and restart reads', () => {
    const db = openMemoryDb();
    let now = 1_800_000_000_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);

    machine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      reason: '403 TOS_VIOLATION: credential disabled',
      appealUrl: 'https://provider.example/appeal',
    });

    expect(rowOf(db, 'antigravity', 'fp-terminal')).toMatchObject({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
      verificationUrl: null,
      updatedAt: now,
    });

    now += 1_000;
    machine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      failure: 'model_unavailable',
      status: 400,
      reason: '400 model_not_found: secondary catalog failure',
    });

    const latched = rowOf(db, 'antigravity', 'fp-terminal');
    expect(latched).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
      updatedAt: now,
    });
    expect(latched?.detail).toMatchObject({
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      reason: '403 TOS_VIOLATION: credential disabled',
      lastError: {
        failure: 'model_unavailable',
        status: 400,
        reason: '400 model_not_found: secondary catalog failure',
      },
    });

    const restartedReader = new ProviderCredentialStateMachine(db, () => now);
    expect(restartedReader.read('antigravity', 'fp-terminal')).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
    });

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      snapshot: { kind: 'available', rateLimited: false, windows: [] },
    });
    expect(rowOf(db, 'antigravity', 'fp-terminal')?.state).toBe('credential_terminal');

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'antigravity',
      credentialFingerprint: 'fp-terminal',
      snapshot: { kind: 'reauth_required', reason: 'scope_missing' },
    });
    expect(rowOf(db, 'antigravity', 'fp-terminal')?.state).toBe('credential_terminal');

    now += 1_000;
    machine.resetCredential('antigravity', 'fp-terminal');
    expect(rowOf(db, 'antigravity', 'fp-terminal')).toMatchObject({
      state: 'healthy',
      resetAt: null,
      appealUrl: null,
      verificationUrl: null,
      detail: null,
      updatedAt: now,
    });
  });

  test('stores usage limit reset evidence without inferring provider health', () => {
    const db = openMemoryDb();
    const now = 1_800_000_100_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);
    const resetsAt = '2027-01-15T00:00:00.000Z';

    machine.recordFailure({
      provider: 'claude',
      credentialFingerprint: 'fp-quota',
      failure: 'quota',
      status: 429,
      reason: 'usage limit reached',
      resetsAt,
      rateLimitType: 'five_hour',
    });

    expect(rowOf(db, 'claude', 'fp-quota')).toMatchObject({
      state: 'usage_limit',
      resetAt: Date.parse(resetsAt),
      updatedAt: now,
    });
    expect(rowOf(db, 'claude', 'fp-quota')?.detail).toMatchObject({
      failure: 'quota',
      status: 429,
      reason: 'usage limit reached',
      rateLimitType: 'five_hour',
    });
  });

  test('keeps permission evidence distinct from a terminal credential', () => {
    const db = openMemoryDb();
    const machine = new ProviderCredentialStateMachine(db, () => 1_800_000_200_000);

    machine.recordFailure({
      provider: 'acp',
      credentialFingerprint: 'fp-permission',
      failure: 'provider',
      status: 403,
      reason: 'PERMISSION_DENIED: workspace verification required',
      verificationUrl: 'https://provider.example/verify',
    });

    expect(rowOf(db, 'acp', 'fp-permission')).toMatchObject({
      state: 'permission_error',
      verificationUrl: 'https://provider.example/verify',
      appealUrl: null,
    });
  });

  test('uses accountUsage snapshots as evidence and never probes for health', () => {
    const db = openMemoryDb();
    let now = 1_800_000_300_000;
    const machine = new ProviderCredentialStateMachine(db, () => now);

    machine.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'fp-usage',
      snapshot: {
        kind: 'available',
        rateLimited: true,
        windows: [
          { label: 'weekly', usedRatio: 1, resetsAt: '2027-01-16T00:00:00.000Z' },
          { label: 'daily', usedRatio: 0.5, resetsAt: '2027-01-15T00:00:00.000Z' },
        ],
      },
    });
    expect(rowOf(db, 'codex', 'fp-usage')).toMatchObject({
      state: 'usage_limit',
      resetAt: Date.parse('2027-01-16T00:00:00.000Z'),
    });

    now += 1_000;
    machine.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'fp-usage',
      snapshot: { kind: 'available', rateLimited: false, windows: [] },
    });
    expect(rowOf(db, 'codex', 'fp-usage')?.state).toBe('healthy');
  });

  test('a booted coordinator turn records its provider failure in the shared state machine', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedChiefThread(s, 'credential-thread-coordinator');
    seedCoordinatorProvider(s, 'credential-coordinator');
    sendChiefMessage(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: 'trigger the provider failure' },
    );

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({
        overrides: { pi: failingCoordinatorRuntime() },
      }),
      stateMachine: s.ctx.providerCredentialStateMachine,
      tickMs: 60_000,
    });
    disposables.push(async () => {
      await coordinator.close();
    });

    coordinator.wake(threadId);
    await coordinator.idle();

    const row = await waitForRow(s.db, 'stub-gw', `${s.team.id}:stub-gw`);
    expect(row).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
    });
  });

  test('a worker quota failure reported through /status marks the shared credential usage_limit', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner' });
    const token = machineToken(s, machineId);
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    const dispatched = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        prompt: 'Ship the export fix',
        cwd: '/tmp/credential-worker',
        clientMessageId: 'dispatch-credential',
      }),
    });
    expect(dispatched.status).toBe(200);
    const worker = (await dispatched.json()) as { workerSessionId: string };
    const sessionId = worker.workerSessionId;
    const machineHeaders = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };

    const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: machineHeaders,
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run the export' } },
          { oarSeq: 1, at: 2, kind: 'assistant', payload: { text: 'working' } },
          {
            oarSeq: 2,
            at: 3,
            kind: 'error',
            payload: {
              event: 'turn_ended',
              outcome: 'failed',
              failure: 'quota',
              reason: 'usage limit reached',
              retryAfterMs: 1_000,
            },
          },
        ],
      }),
    });
    expect(appended.status).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('rate_limited');

    const reported = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: machineHeaders,
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'failed' }),
    });
    expect(reported.status).toBe(200);

    const runtime = s.db
      .select({ runtime: sessionTable.runtime })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runtime;
    expect(runtime).toBeDefined();
    const row = await waitForRow(s.db, runtime ?? 'antigravity', `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({ state: 'usage_limit' });
    expect(row?.detail).toMatchObject({ failure: 'quota', reason: 'usage limit reached' });
  });

  test('a trailing teardown exited error does not overwrite a failed auth turn', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-exited' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(
      s,
      machineId,
      token,
      'dispatch-exited-tail',
    );

    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'auth',
          credential: 'rejected',
          status: 403,
          reason: 'TOS_VIOLATION: credential revoked',
          appealUrl: 'https://provider.example/appeal',
        },
      },
      {
        oarSeq: 2,
        at: 3,
        kind: 'error',
        payload: { event: 'exited', code: null, reason: 'terminated by signal' },
      },
    ]);

    const reported = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'failed' }),
    });
    expect(reported.status).toBe(200);

    const runtime = s.db
      .select({ runtime: sessionTable.runtime })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runtime;
    const row = await waitForRow(s.db, runtime ?? 'antigravity', `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({
      state: 'credential_terminal',
      appealUrl: 'https://provider.example/appeal',
    });
    expect(row?.detail).toMatchObject({ failure: 'auth', credential: 'rejected', status: 403 });
  });

  test('a runner refusal error does not mark the runtime provider failed', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-refusal' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-refusal');

    await appendWorkerRecords(s, sessionId, headers, [
      {
        oarSeq: 0,
        at: 1,
        kind: 'error',
        payload: {
          event: 'runner_refused',
          outcome: 'failed',
          reason: 'workspace disk 256 MB is below floor 10000 MB',
          message: 'workspace disk 256 MB is below floor 10000 MB',
        },
      },
    ]);

    const reported = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'failed' }),
    });
    expect(reported.status).toBe(200);

    const runtime = s.db
      .select({ runtime: sessionTable.runtime })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runtime;
    expect(runtime).toBeDefined();
    expect(rowOf(s.db, runtime ?? 'antigravity', `${s.team.id}:${runtime}`)).toBeUndefined();
  });

  test('a later successful turn clears an earlier error in the same millisecond', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-same-ms' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-same-ms');

    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 10, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 10,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'auth',
          credential: 'rejected',
          status: 403,
          reason: 'TOS_VIOLATION: credential revoked',
          appealUrl: 'https://provider.example/appeal',
        },
      },
      {
        oarSeq: 2,
        at: 10,
        kind: 'lifecycle',
        payload: { event: 'turn_ended', outcome: 'completed' },
      },
    ]);

    const reported = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'failed' }),
    });
    expect(reported.status).toBe(200);

    const runtime = s.db
      .select({ runtime: sessionTable.runtime })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runtime;
    expect(rowOf(s.db, runtime ?? 'antigravity', `${s.team.id}:${runtime}`)).toBeUndefined();
  });

  test('an appended quota failure latches usage_limit while the worker parks', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-park' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-park');

    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          reason: 'usage limit reached',
          retryAfterMs: 1_000,
        },
      },
    ]);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('rate_limited');

    const runtime = s.db
      .select({ runtime: sessionTable.runtime })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()?.runtime;
    const row = await waitForRow(s.db, runtime ?? 'antigravity', `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({ state: 'usage_limit' });
    expect(row?.detail).toMatchObject({ failure: 'quota', reason: 'usage limit reached' });
  });

  async function reportFailed(
    s: TestServer,
    sessionId: string,
    headers: Record<string, string>,
    status: 'failed' | 'rate_limited' = 'failed',
  ): Promise<string> {
    const reported = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, runEpoch: 1, status }),
    });
    expect(reported.status).toBe(200);
    return (
      s.db
        .select({ runtime: sessionTable.runtime })
        .from(sessionTable)
        .where(eq(sessionTable.id, sessionId))
        .get()?.runtime ?? 'antigravity'
    );
  }

  test('quota wording on a provider failure survives the /append then /status failed sequence', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-wording' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-wording');
    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'provider',
          status: 429,
          reason: 'usage limit reached',
          resetsAt: '2027-01-15T00:00:00.000Z',
        },
      },
    ]);
    const runtime = await reportFailed(s, sessionId, headers);
    const row = await waitForRow(s.db, runtime, `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({
      state: 'usage_limit',
      resetAt: Date.parse('2027-01-15T00:00:00.000Z'),
    });
  });

  test('a rate_limited /status with a plain provider failure in the stream still marks usage_limit', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-rl-status' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-rl-status');
    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'provider',
          reason: 'upstream hiccup',
        },
      },
    ]);
    const runtime = await reportFailed(s, sessionId, headers, 'rate_limited');
    const row = await waitForRow(s.db, runtime, `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({ state: 'usage_limit' });
  });

  test('an auth rejection whose reason mentions a rate limit stays credential_terminal', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-auth-wording' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(
      s,
      machineId,
      token,
      'dispatch-auth-wording',
    );
    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'auth',
          credential: 'rejected',
          reason: 'key rejected after rate limit probe',
        },
      },
    ]);
    const runtime = await reportFailed(s, sessionId, headers);
    const row = await waitForRow(s.db, runtime, `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({ state: 'credential_terminal' });
  });

  test('a failure after a completed turn is recorded, and subagent turn_ended does not clear a root failure', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-turns' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-turns');
    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'lifecycle',
        payload: { event: 'turn_ended', outcome: 'completed' },
      },
      { oarSeq: 2, at: 3, kind: 'error', payload: { error: 'permission denied: missing scope' } },
    ]);
    const runtime = await reportFailed(s, sessionId, headers);
    expect((await waitForRow(s.db, runtime, `${s.team.id}:${runtime}`))?.state).toBe(
      'permission_error',
    );

    const s2 = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s2.dispose());
    const machine2 = insertMachine(s2, { name: 'credential-runner-subagent' });
    const token2 = machineToken(s2, machine2);
    const w2 = await dispatchWorker(s2, machine2, token2, 'dispatch-subagent');
    await appendWorkerRecords(s2, w2.sessionId, w2.headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'auth',
          credential: 'rejected',
          status: 403,
          reason: 'TOS_VIOLATION: credential revoked',
        },
      },
      {
        oarSeq: 2,
        at: 3,
        kind: 'lifecycle',
        payload: { event: 'turn_ended', outcome: 'completed', agentPath: ['sub-1'] },
      },
    ]);
    const runtime2 = await reportFailed(s2, w2.sessionId, w2.headers);
    expect((await waitForRow(s2.db, runtime2, `${s2.team.id}:${runtime2}`))?.state).toBe(
      'credential_terminal',
    );
  });

  test('a non-pi runtime keys the credential by runtime even when the model id contains a slash', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'credential-runner-slash-model' });
    const token = machineToken(s, machineId);
    const { sessionId, headers } = await dispatchWorker(s, machineId, token, 'dispatch-slash');
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, { model: 'anthropic/claude-opus-5-5' });
    await appendWorkerRecords(s, sessionId, headers, [
      { oarSeq: 0, at: 1, kind: 'user', payload: { text: 'run' } },
      {
        oarSeq: 1,
        at: 2,
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          reason: 'usage limit reached',
        },
      },
    ]);
    const runtime = await reportFailed(s, sessionId, headers);
    expect(runtime).not.toBe('pi');
    const row = await waitForRow(s.db, runtime, `${s.team.id}:${runtime}`);
    expect(row).toMatchObject({ state: 'usage_limit' });
    expect(rowOf(s.db, 'anthropic', `${s.team.id}:anthropic`)).toBeUndefined();
  });

  test('billing exhaustion latches usage_limit with cooldown across all 24 OAR harnesses and custom API providers', () => {
    const db = openMemoryDb();
    const now = 1_700_000_000_000;
    const sm = new ProviderCredentialStateMachine(db, () => now);
    const providers = [...OAR_MANAGED_HARNESSES.map((h) => h.id), 'anthropic-ultra'];
    for (const provider of providers) {
      const row = sm.recordFailure({
        provider,
        credentialFingerprint: `team-1:${provider}`,
        failure: 'billing',
        status: 400,
        reason: 'Your credit balance is too low to access the Anthropic API.',
      });
      expect(row.state, `${provider} state`).toBe('usage_limit');
      expect(row.detail?.failure, `${provider} detail.failure`).toBe('billing');
      expect(
        teamWideProviderQuotaCooldownUntil(db, 'team-1', provider, now),
        `${provider} cooldown`,
      ).toBe(provider === 'codebuddy' ? null : now + 60_000);
    }
  });

  test('classifyFailure enforces rejected-auth precedence and HTTP 403 permission boundaries', () => {
    const db = openMemoryDb();
    const sm = new ProviderCredentialStateMachine(db, () => 1_700_000_000_000);

    const rejectedAuthWith403 = sm.recordFailure({
      provider: 'openai',
      credentialFingerprint: 'team-1:openai-auth-403',
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      verificationUrl: 'https://verify.example/check',
      reason: 'permission denied',
    });
    expect(rejectedAuthWith403.state).toBe('credential_terminal');

    const nonAuthRejected = sm.recordFailure({
      provider: 'openai',
      credentialFingerprint: 'team-1:openai-non-auth-rejected',
      failure: 'provider_error',
      credential: 'rejected',
      status: 500,
      reason: 'upstream transient failure',
    });
    expect(nonAuthRejected.state).toBe('provider_error');

    const bare403 = sm.recordFailure({
      provider: 'openai',
      credentialFingerprint: 'team-1:openai-bare-403',
      failure: 'unknown',
      status: 403,
      reason: 'forbidden',
    });
    expect(bare403.state).toBe('permission_error');

    const bare502 = sm.recordFailure({
      provider: 'openai',
      credentialFingerprint: 'team-1:openai-bare-502',
      failure: 'unknown',
      status: 502,
      reason: 'bad gateway',
    });
    expect(bare502.state).toBe('provider_error');
  });

  test('recordAccountUsage maps reauth_required, unavailable, and unsupported snapshots accurately', () => {
    const db = openMemoryDb();
    const sm = new ProviderCredentialStateMachine(db, () => 1_700_000_000_000);

    const scopeMissing = sm.recordAccountUsage({
      provider: 'claude',
      credentialFingerprint: 'team-1:claude-scope',
      snapshot: { kind: 'reauth_required', reason: 'scope_missing' },
    });
    expect(scopeMissing.state).toBe('permission_error');

    const tokenRevoked = sm.recordAccountUsage({
      provider: 'claude',
      credentialFingerprint: 'team-1:claude-revoked',
      snapshot: { kind: 'reauth_required', reason: 'token_revoked' },
    });
    expect(tokenRevoked.state).toBe('credential_terminal');

    const tokenExpired = sm.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'team-1:codex-expired',
      snapshot: { kind: 'unavailable', reason: 'access_token_expired' },
    });
    expect(tokenExpired.state).toBe('credential_terminal');

    const upstreamUnavailable = sm.recordAccountUsage({
      provider: 'codex',
      credentialFingerprint: 'team-1:codex-503',
      snapshot: { kind: 'unavailable', reason: 'upstream_503' },
    });
    expect(upstreamUnavailable.state).toBe('provider_error');

    const unsupported = sm.recordAccountUsage({
      provider: 'gemini',
      credentialFingerprint: 'team-1:gemini-unsupported',
      snapshot: { kind: 'unsupported', reason: 'no_usage_endpoint' },
    });
    expect(unsupported.state).toBe('healthy');
  });
});
