import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { session } from '../../apps/server/src/db/schema.js';
import { bootRealServer, type RealServer, waitFor } from './helpers.js';

let server: RealServer;
let machineId = '';
let machineToken = '';
let streamAbort: AbortController;

async function post(
  path: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
}

const workerSessions = () =>
  server.db
    .select()
    .from(session)
    .where(eq(session.teamId, server.teamId))
    .all()
    .filter((row) => row.kind === 'worker');

async function dispatch(clientMessageId: string): Promise<string> {
  const res = await post('/api/oar/worker-sessions', {
    machineId,
    prompt: 'ship it',
    cwd: '/tmp/project',
    clientMessageId,
  });
  expect(res.status).toBe(200);
  return (res.body as { workerSessionId: string }).workerSessionId;
}

beforeEach(async () => {
  server = await bootRealServer({ providerBaseUrl: 'http://127.0.0.1:9' });
  const enrolled = await post(
    '/api/machine/enroll',
    {
      teamId: server.teamId,
      name: 'idempotency-runner',
      cliVersion: '0.0.0-test',
      capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: RUNNER_PROTOCOL_VERSION },
    },
    server.apiKey,
  );
  expect(enrolled.status).toBe(200);
  const machine = enrolled.body as { machineId: string; token: string };
  machineId = machine.machineId;
  machineToken = machine.token;

  streamAbort = new AbortController();
  const stream = await fetch(`${server.url}/api/machine/stream`, {
    headers: { authorization: `Bearer ${machineToken}` },
    signal: streamAbort.signal,
  });
  expect(stream.status).toBe(200);
  // Drain dispatches; no worker loop runs here, only the runner connection matters.
  void (async () => {
    const reader = stream.body?.getReader();
    if (reader === undefined) return;
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    } catch {
      // aborted on teardown
    }
  })();
  await waitFor(() => server.svc.machineHub?.isConnected(machineId) === true, 5_000, 5);
});

afterEach(async () => {
  streamAbort.abort();
  await server.close();
});

test('the same client message id dispatched twice starts one worker session', async () => {
  const first = await dispatch('attempt-1');
  const second = await dispatch('attempt-1');
  expect(second).toBe(first);
  const rows = workerSessions();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.dispatchClientMessageId).toBe('attempt-1');
});

test('a different client message id starts a second worker session', async () => {
  const first = await dispatch('attempt-1');
  const second = await dispatch('attempt-2');
  expect(second).not.toBe(first);
  const rows = workerSessions();
  expect(rows.map((row) => row.dispatchClientMessageId).sort()).toEqual(['attempt-1', 'attempt-2']);
});
