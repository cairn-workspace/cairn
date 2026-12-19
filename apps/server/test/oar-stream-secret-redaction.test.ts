import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import { machine as machineTable } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-secret-redaction';
// Obvious fixtures only: never put a real credential in this file.
const OPENAI_KEY = ['sk', 'test', '4f9a2c1b8d7e6f5a4b3c2d1e'].join('-');
const GITHUB_TOKEN = 'ghp_test000000000000000000000000000000';
const BEARER_SECRET = 'testbearer0abcdefghijklmnopqrstuvwxyz';
const OPAQUE_CREDENTIAL = 'opaque-credential-value';
const RAW_SECRETS = [OPENAI_KEY, GITHUB_TOKEN, BEARER_SECRET, OPAQUE_CREDENTIAL];

const disposables: Array<() => void> = [];
const dirs: string[] = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

interface RedactedPayload {
  message: {
    role: string;
    content: [
      { type: string; text: string },
      {
        type: string;
        input: {
          headers: { authorization: string };
          env: { GITHUB_TOKEN: string };
          note: string;
          requests: Array<{ body: { nested: string[] } }>;
        };
      },
    ];
  };
  secretNamedKey: Record<string, string>;
}

function nestedPayload(): Record<string, unknown> {
  return {
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: `openai key is ${OPENAI_KEY}` },
        {
          type: 'tool_use',
          input: {
            headers: { authorization: OPAQUE_CREDENTIAL },
            env: { GITHUB_TOKEN },
            note: `curl -H "Authorization: Bearer ${BEARER_SECRET}" https://example.test`,
            requests: [{ body: { nested: ['deeper', `again ${OPENAI_KEY}`] } }],
          },
        },
      ],
    },
    secretNamedKey: { [OPENAI_KEY]: 'value under a secret-shaped key' },
  };
}

function expectNoRawSecrets(text: string): void {
  for (const secret of RAW_SECRETS) expect(text).not.toContain(secret);
}

function expectRedacted(text: string): void {
  expectNoRawSecrets(text);
  expect(text).toContain('[REDACTED]');
}

function expectNestedRedacted(payload: RedactedPayload): void {
  expect(payload.message.role).toBe('assistant');
  expect(payload.message.content[0].text).toBe('openai key is [REDACTED]');
  expect(payload.message.content[1].input.headers.authorization).toBe('[REDACTED]');
  expect(payload.message.content[1].input.env.GITHUB_TOKEN).toBe('[REDACTED]');
  expect(payload.message.content[1].input.note).toBe(
    'curl -H "Authorization: [REDACTED]" https://example.test',
  );
  expect(payload.message.content[1].input.requests[0]?.body.nested).toEqual([
    'deeper',
    'again [REDACTED]',
  ]);
  expect(Object.keys(payload.secretNamedKey)).toEqual(['[REDACTED]']);
}

function streamDir(): string {
  const dir = makeTestTempDir('oar-redaction-');
  dirs.push(dir);
  return dir;
}

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}` };
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function setupSession(
  s: TestServer,
): Promise<{ machineId: string; token: string; sessionId: string }> {
  const machineId = insertMachine(s, { name: 'tw-dev' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const res = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${machineId}`,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { session: { id: string } };
  return { machineId, token, sessionId: body.session.id };
}

async function appendNested(s: TestServer, sessionId: string, token: string): Promise<Response> {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      sessionId,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: 1, kind: 'tool', payload: nestedPayload() }],
    }),
  });
}

type SseEvent = { data: Record<string, unknown> };

async function openEvents(s: TestServer, path: string) {
  const ctrl = new AbortController();
  const res = await s.app.request(path, { headers: ownerHeaders(), signal: ctrl.signal });
  if (!res.body) throw new Error('SSE response has no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';

  function drain(): void {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) return;
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (data !== '') events.push({ data: JSON.parse(data) as Record<string, unknown> });
    }
  }

  async function next(timeoutMs = 3000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      drain();
      const event = events.shift();
      if (event !== undefined) return event;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('SSE stream timeout');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      });
      const read = await Promise.race([reader.read(), timedOut]);
      clearTimeout(timer);
      if (read === null) throw new Error('SSE stream timeout');
      if (read.done) throw new Error('SSE stream closed');
      buffer += decoder.decode(read.value, { stream: true });
    }
  }

  return {
    status: res.status,
    next,
    close(): void {
      ctrl.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

describe('OAR secret redaction across append, records, and SSE', () => {
  test('store redacts secrets nested in append payloads before writing and reading', async () => {
    const db = openMemoryDb();
    const teamId = seed(db).team.id;
    const dir = streamDir();
    const store = new OarStreamStore({ db, streamsDir: dir });
    const session = await store.createSession({
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
    });

    await store.append({
      sessionId: session.id,
      runEpoch: 1,
      records: [{ oarSeq: 0, at: 1, kind: 'tool', payload: nestedPayload() }],
    });

    expectRedacted(readFileSync(join(dir, `${session.id}.jsonl`), 'utf8'));
    const read = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      afterSeq: 0,
      limit: 10,
    });
    expectRedacted(JSON.stringify(read));
    expectNestedRedacted(read.records[0]?.payload as RedactedPayload);
  });

  test('machine append API persists only the redacted nested payload', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const { sessionId, token } = await setupSession(s);

    const response = await appendNested(s, sessionId, token);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ accepted: 1, duplicates: 0, lastGlobalSeq: 1 });
    expectNoRawSecrets(JSON.stringify(body));

    expectRedacted(readFileSync(join(s.homeDir, 'streams', `${sessionId}.jsonl`), 'utf8'));
  });

  test('owner records API returns the redacted nested payload, never raw secrets', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const { sessionId, token } = await setupSession(s);
    expect((await appendNested(s, sessionId, token)).status).toBe(200);

    const response = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&afterSeq=0&limit=10`,
      { headers: ownerHeaders() },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expectRedacted(text);
    const body = JSON.parse(text) as { records: Array<{ payload: RedactedPayload }> };
    expect(body.records).toHaveLength(1);
    expectNestedRedacted(body.records[0]?.payload as RedactedPayload);
  });

  test('SSE replay delivers redacted records instead of raw secrets', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const { sessionId, token } = await setupSession(s);
    expect((await appendNested(s, sessionId, token)).status).toBe(200);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    expect(stream.status).toBe(200);

    const event = await stream.next();
    expect(event.data.type).toBe('records');
    expectRedacted(JSON.stringify(event.data));
    const records = event.data.records as Array<{ payload: RedactedPayload }>;
    expect(records).toHaveLength(1);
    expectNestedRedacted(records[0]?.payload as RedactedPayload);
  });

  test('SSE live append delivers redacted records instead of raw secrets', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const { sessionId, token } = await setupSession(s);

    const stream = await openEvents(s, `/api/oar/sessions/${sessionId}/events?afterSeq=0`);
    disposables.push(() => stream.close());
    expect((await appendNested(s, sessionId, token)).status).toBe(200);

    const event = await stream.next();
    expect(event.data.type).toBe('records');
    expectRedacted(JSON.stringify(event.data));
    const records = event.data.records as Array<{ payload: RedactedPayload }>;
    expect(records).toHaveLength(1);
    expectNestedRedacted(records[0]?.payload as RedactedPayload);
  });
});
