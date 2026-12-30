import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { redactSecrets, type TracingSettings, type TracingTestResponse } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { secret } from '../src/db/schema.js';
import { grantedSecretNames } from '../src/services/integrations/secrets.js';
import {
  emitLangfuseScore,
  emitSummaryCallSpan,
  flushRuntimeOtel,
  shutdownRuntimeOtel,
} from '../src/system/runtime-otel.js';
import { bootServer, req, type TestServer } from './helpers.js';

const PUBLIC_KEY = 'pk-lf-test-public';
const SECRET_KEY = 'sk-lf-test-secret-value';
const BASIC = `Basic ${Buffer.from(`${PUBLIC_KEY}:${SECRET_KEY}`).toString('base64')}`;

interface Call {
  method: string;
  url: string;
  headers: Record<string, unknown>;
  body: string;
}

let collector: Server;
let address: string;
let answerStatus = 200;
let s: TestServer;
const calls: Call[] = [];

const traces = () => calls.filter((call) => call.url.endsWith('/v1/traces'));
const settings = async (res: Response) => (await res.json()) as TracingSettings;
const path = () => `/api/teams/${s.team.id}/tracing`;
const put = (body: unknown) => req(s.app, 'PUT', path(), body);
const langfuse = (extra: Record<string, unknown> = {}) => ({
  service: 'langfuse',
  address,
  publicKey: PUBLIC_KEY,
  key: SECRET_KEY,
  ...extra,
});
const emit = async () => {
  emitSummaryCallSpan({
    stage: 'test',
    provider: 'test',
    model: 'test',
    startMs: Date.now(),
    endMs: Date.now(),
  });
  await flushRuntimeOtel();
};

beforeAll(async () => {
  collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      calls.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const allowed =
        request.headers.authorization === BASIC || request.headers['x-team'] === 'team-token-1';
      response.statusCode = allowed ? answerStatus : 401;
      response.setHeader('content-type', 'application/json');
      response.end(
        request.url === '/api/public/projects' ? '{"data":[{"id":"p","name":"My project"}]}' : '{}',
      );
    });
  });
  await new Promise<void>((done) => collector.listen(0, '127.0.0.1', done));
  address = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await shutdownRuntimeOtel();
  collector.closeAllConnections();
  collector.close();
});

beforeEach(() => {
  for (const name of ['ENDPOINT', 'HEADERS', 'ENV_FILE', 'ENVIRONMENT']) {
    vi.stubEnv(`CAIRN_OTEL_${name}`, undefined);
  }
  calls.length = 0;
  answerStatus = 200;
  s = bootServer();
});

afterEach(() => vi.unstubAllEnvs());

describe('tracing settings (#7059)', () => {
  test('nothing is sent until a connection is saved and turned on, then without a restart', async () => {
    expect(await settings(await req(s.app, 'GET', path()))).toMatchObject({
      enabled: false,
      address: null,
      hasKey: false,
      managedByEnvironment: false,
      lastDelivery: null,
    });
    expect((await put({ enabled: true })).status).toBe(400);

    const saved = await put({ connection: langfuse({ address: `${address}/api/public/otel/` }) });
    const text = await saved.text();
    expect(JSON.parse(text)).toMatchObject({
      enabled: false,
      address,
      publicKey: PUBLIC_KEY,
      hasKey: true,
    });
    expect(text).not.toContain(SECRET_KEY);
    await emit();
    expect(traces()).toHaveLength(0);

    await put({ enabled: true });
    await emit();
    expect(traces()).toHaveLength(1);
    expect(traces()[0]).toMatchObject({
      url: '/api/public/otel/v1/traces',
      headers: { authorization: BASIC },
    });
    const after = await settings(await req(s.app, 'GET', path()));
    expect(after.lastDelivery).toEqual({ at: expect.any(Number), error: null });

    emitLangfuseScore({ traceId: 't', name: 'user_interrupt', value: 1 });
    await vi.waitFor(() =>
      expect(calls.some((call) => call.url === '/api/public/scores')).toBe(true),
    );

    await put({ enabled: false });
    await emit();
    expect(traces()).toHaveLength(1);
  });

  test('a refused delivery is reported and disappears with the connection', async () => {
    await put({ connection: langfuse(), enabled: true });
    answerStatus = 400;
    await emit();
    const failed = await settings(await req(s.app, 'GET', path()));
    expect(failed.lastDelivery?.error).toBeTruthy();

    const removed = await settings(await put({ connection: null }));
    expect(removed).toMatchObject({ enabled: false, address: null, hasKey: false });
    expect(removed.lastDelivery).toBeNull();
    expect(s.db.select().from(secret).where(eq(secret.teamId, s.team.id)).all()).toHaveLength(0);
  });

  test('a saved key is kept for the same host and never sent to another one', async () => {
    await put({ connection: langfuse() });
    const kept = await put({ connection: langfuse({ key: '', address: `${address}/` }) });
    expect((await settings(kept)).hasKey).toBe(true);

    const elsewhere = langfuse({ key: '', address: 'http://127.0.0.1:9' });
    expect((await put({ connection: elsewhere })).status).toBe(400);
    expect((await req(s.app, 'POST', `${path()}/test`, elsewhere)).status).toBe(400);
  });

  test('the connection test tells a good key, a wrong key and a silent address apart', async () => {
    const run = async (body: unknown) =>
      (await (await req(s.app, 'POST', `${path()}/test`, body)).json()) as TracingTestResponse;
    expect(await run(langfuse())).toMatchObject({ ok: true, projectName: 'My project' });
    expect(await run(langfuse({ key: 'wrong' }))).toMatchObject({ ok: false, problem: 'refused' });
    expect(await run(langfuse({ address: 'http://127.0.0.1:9' }))).toMatchObject({
      ok: false,
      problem: 'unreachable',
    });
    expect(s.db.select().from(secret).all()).toHaveLength(0);
  });

  test('any OTLP address takes its own headers, and only their names come back', async () => {
    const connection = { service: 'otlp', address: `${address}/otlp`, key: 'x-team=team-token-1' };
    const saved = await put({ connection, enabled: true });
    const text = await saved.text();
    expect(JSON.parse(text)).toMatchObject({ service: 'otlp', headerNames: ['x-team'] });
    expect(text).not.toContain('team-token-1');
    await emit();
    expect(traces()[0]).toMatchObject({
      url: '/otlp/v1/traces',
      headers: { 'x-team': 'team-token-1' },
    });
    expect(redactSecrets('header team-token-1 leaked').value).not.toContain('team-token-1');
    expect((await put({ connection: { ...connection, key: 'no separator' } })).status).toBe(400);
  });

  test.each(['ftp://langfuse.test', 'langfuse.test', 'https://user:pass@langfuse.test'])(
    'the address %s is refused',
    async (bad) => {
      expect((await put({ connection: langfuse({ address: bad }) })).status).toBe(400);
    },
  );

  test('the server environment wins, and the page can only show it', async () => {
    await put({ connection: langfuse({ address: 'http://127.0.0.1:9' }), enabled: true });
    vi.stubEnv(
      'CAIRN_OTEL_ENDPOINT',
      `${address.replace('http://', `http://${PUBLIC_KEY}:${SECRET_KEY}@`)}/api/public/otel`,
    );
    const shown = await req(s.app, 'GET', path());
    const text = await shown.text();
    expect(JSON.parse(text)).toMatchObject({
      managedByEnvironment: true,
      enabled: true,
      service: 'langfuse',
      address,
    });
    expect(text).not.toContain(SECRET_KEY);
    expect((await put({ enabled: false })).status).toBe(409);
    await emit();
    expect(traces()).toHaveLength(1);
  });

  test('saved secrets are removed from every kind of span before it leaves', async () => {
    await put({ connection: langfuse(), enabled: true });
    emitSummaryCallSpan({
      stage: 'test',
      provider: 'p',
      model: 'm',
      startMs: 1,
      endMs: 2,
      diagnostics: `saw ${SECRET_KEY}`,
    });
    await flushRuntimeOtel();
    expect(traces()).toHaveLength(1);
    expect(traces()[0]?.body).not.toContain(SECRET_KEY);
  });

  test('a task can never be given the tracing key', async () => {
    await put({ connection: langfuse() });
    const ids = s.db
      .select()
      .from(secret)
      .all()
      .map((row) => row.id);
    expect(ids).toHaveLength(2);
    expect(grantedSecretNames(s.db, s.team.id, ids, null)).toEqual([]);
  });
});
