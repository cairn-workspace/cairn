import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type FeedbackStatusResponse, feedbackStatusResponseSchema } from '@cairn/shared';
import { runTaskCliCommand } from '@cairn/shared/task-cli';
import { type ServerType, serve } from '@hono/node-server';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { team as teamTable } from '../src/db/schema/core.js';
import { bootServer, ownerHeaders } from './helpers.js';

const AUTH_TOKEN = 'feedback-outbox-test-token-0123456789';

type RelayMode = 'ok' | '503' | '429' | '413' | 'hang';

interface FakeRelay {
  url: string;
  received: Array<{ reportId?: string; message: string; body: Record<string, unknown> }>;
  mode: { current: RelayMode };
  failNext: { count: number };
  delayMs: { current: number };
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function startFakeRelay(): Promise<FakeRelay> {
  const received: FakeRelay['received'] = [];
  const hanging: ServerResponse[] = [];
  const mode = { current: 'ok' as RelayMode };
  const failNext = { count: 0 };
  const delayMs = { current: 0 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      received.push({
        ...(typeof body.reportId === 'string' ? { reportId: body.reportId } : {}),
        message: typeof body.message === 'string' ? body.message : '',
        body,
      });
      if (mode.current === 'hang') {
        hanging.push(res);
        return;
      }
      const respond = () => {
        if (res.writableEnded) return;
        if (failNext.count > 0) {
          failNext.count -= 1;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'relay temporarily unavailable' }));
          return;
        }
        const errorCodes: Partial<Record<RelayMode, number>> = {
          '503': 503,
          '429': 429,
          '413': 413,
        };
        const code = errorCodes[mode.current];
        if (code !== undefined) {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `simulated ${code}` }));
          return;
        }
        const seq = 4320 + received.length;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            id: `cairn-workspace/cairn#${seq}`,
            issueUrl: `https://github.com/cairn-workspace/cairn/issues/${seq}`,
            issueNumber: seq,
          }),
        );
      };
      if (delayMs.current > 0) setTimeout(respond, delayMs.current);
      else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const relay: FakeRelay = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/submit`,
    received,
    mode,
    failNext,
    delayMs,
    async close() {
      for (const r of hanging) r.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanups.push(() => relay.close());
  return relay;
}

async function startAppHttpServer(s: {
  app: { fetch: (req: Request) => Response | Promise<Response> };
}): Promise<{ baseUrl: string; close(): Promise<void> }> {
  return await new Promise((resolve) => {
    let server: ServerType | undefined;
    server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      resolve({
        baseUrl: `http://127.0.0.1:${info.port}`,
        close: () =>
          new Promise<void>((done) => {
            if (server) server.close(() => done());
            else done();
          }),
      });
    });
  });
}

function authReq(token = AUTH_TOKEN): Record<string, string> {
  return { 'content-type': 'application/json', ...ownerHeaders(token) };
}

async function postFeedback(
  s: { app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> } },
  body: Record<string, unknown>,
  token = AUTH_TOKEN,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await s.app.request('/api/feedback', {
    method: 'POST',
    headers: authReq(token),
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function queryOutbox(
  db: unknown,
  id: string,
):
  | {
      id: string;
      status: string;
      attempts: number;
      nextAttemptAt: number | null;
      leaseUntil: number | null;
      lastError: string | null;
      issueUrl: string | null;
    }
  | undefined {
  const sqlite = (
    db as unknown as {
      $client: {
        prepare(sql: string): { get(rowId: string): Record<string, unknown> | undefined };
      };
    }
  ).$client;
  return sqlite
    .prepare(
      'SELECT id, status, attempts, nextAttemptAt, leaseUntil, lastError, issueUrl FROM feedback_report WHERE id = ?',
    )
    .get(id) as ReturnType<typeof queryOutbox>;
}

async function getStatusRow(
  s: { app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> } },
  reportId: string,
): Promise<{ status: number; body: FeedbackStatusResponse | null }> {
  const res = await s.app.request(`/api/feedback/${encodeURIComponent(reportId)}`, {
    headers: authReq(),
  });
  if (res.status !== 200) return { status: res.status, body: null };
  return { status: 200, body: feedbackStatusResponseSchema.parse(await res.json()) };
}

async function loadOutboxTick(): Promise<
  (input: {
    db: unknown;
    endpoint?: string | null;
    now?: number;
  }) => Promise<Record<string, number>>
> {
  const mod = (await import('../src/system/feedback.js')) as unknown as Record<string, unknown>;
  const tick = mod.runFeedbackOutboxTick;
  expect(typeof tick, 'runFeedbackOutboxTick must be exported').toBe('function');
  return tick as Awaited<ReturnType<typeof loadOutboxTick>>;
}

describe('server feedback outbox pipeline', () => {
  test('delivers synchronously, serves status via GET, and deduplicates replays with the same reportId', async () => {
    const relay = await startFakeRelay();
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    s.ctx.feedbackFetch = fetch;

    const first = await postFeedback(s, {
      message: 'Sidebar crash on click',
      route: '/inbox',
      errorSummary: 'TypeError: cannot read properties',
      includeLogs: false,
      reportId: 'rep-idem-0001',
    });
    expect(first.status).toBe(201);
    expect(first.json.reportId).toBe('rep-idem-0001');
    expect(first.json.status).toBe('sent');
    expect(first.json.issueNumber).toBe(4321);
    expect(String(first.json.issueUrl)).toBe(
      'https://github.com/cairn-workspace/cairn/issues/4321',
    );

    const status = await getStatusRow(s, 'rep-idem-0001');
    expect(status.status).toBe(200);
    expect(status.body?.status).toBe('sent');
    expect(status.body?.attempts).toBe(1);
    expect(status.body?.nextAttemptAt).toBeNull();

    const replay = await postFeedback(s, {
      message: 'Sidebar crash on click (retry after timeout)',
      includeLogs: false,
      reportId: 'rep-idem-0001',
    });
    expect(replay.status).toBe(201);
    expect(replay.json.reportId).toBe('rep-idem-0001');
    expect(relay.received.length).toBe(1);

    expect((await getStatusRow(s, 'nonexistent-report')).status).toBe(404);
    const unauth = await s.app.request('/api/feedback/rep-idem-0001');
    expect(unauth.status).toBe(401);
    expect(relay.received[0]?.body.reportId).toBe('rep-idem-0001');
    expect(String(relay.received[0]?.body.fingerprint)).toMatch(/^fp_[0-9a-f]{16}$/);
  });

  test('concurrent submissions with the same reportId produce a single upstream POST via CAS lease', async () => {
    const relay = await startFakeRelay();
    relay.delayMs.current = 80;
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        postFeedback(s, {
          message: 'double tap submit button',
          includeLogs: false,
          reportId: 'rep-concurrent-001',
        }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(relay.received.length).toBe(1);
    const status = await getStatusRow(s, 'rep-concurrent-001');
    expect(status.body?.status).toBe('sent');
    expect(status.body?.attempts).toBe(1);
  });

  test('client disconnecting mid-request does not cancel or lose server delivery', async () => {
    const relay = await startFakeRelay();
    relay.delayMs.current = 200;
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    const httpSrv = await startAppHttpServer(s);
    cleanups.push(() => httpSrv.close());
    const baseUrl = httpSrv.baseUrl;

    const ac = new AbortController();
    const clientFetch = fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: authReq(),
      body: JSON.stringify({
        message: 'user navigated away',
        includeLogs: false,
        reportId: 'rep-abort-001',
      }),
      signal: ac.signal,
    }).catch((err: unknown) => err);

    setTimeout(() => ac.abort(), 30);
    const clientResult = await clientFetch;
    expect(clientResult).toBeInstanceOf(Error);

    const deadline = Date.now() + 3_000;
    let row = queryOutbox(s.db, 'rep-abort-001');
    while (row?.status !== 'sent' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      row = queryOutbox(s.db, 'rep-abort-001');
    }
    expect(row?.status).toBe('sent');
    expect(relay.received.length).toBe(1);
  });

  test('queued report survives closing and reopening the SQLite database and is delivered by outbox tick', async () => {
    const relay = await startFakeRelay();
    relay.mode.current = '503';
    const dir = makeTestTempDir('cairn-fb-persist-');
    cleanups.push(() => {
      releaseTestTempDir(dir);
    });
    const dbPath = join(dir, 'server.db');
    const db1 = openDbWithHandle(dbPath).db;
    db1
      .insert(teamTable)
      .values({ id: 'team-persist-1', name: 'Persist Test', createdAt: Date.now() })
      .run();
    let db1Closed = false;
    cleanups.push(() => {
      if (!db1Closed) (db1 as unknown as { $client: { close(): void } }).$client.close();
    });

    const { submitFeedbackReport } = await import('../src/system/feedback.js');
    const first = await submitFeedbackReport({
      db: db1,
      teamId: 'team-persist-1',
      body: { message: 'queued while relay down', reportId: 'rep-persist-001' },
      homeDir: dir,
      dataDir: dir,
      endpoint: relay.url,
      extraSecrets: [],
    });
    expect(first.httpStatus).toBe(201);
    expect(first.body).toMatchObject({ status: 'queued', reportId: 'rep-persist-001' });
    relay.mode.current = 'ok';

    // Close handle and open a brand-new connection on the same file (simulates server restart).
    (db1 as unknown as { $client: { close(): void } }).$client.close();
    db1Closed = true;

    const db2 = openDbWithHandle(dbPath).db;
    cleanups.push(() => {
      (db2 as unknown as { $client: { close(): void } }).$client.close();
    });
    const tick = await loadOutboxTick();
    const stats = await tick({ db: db2, endpoint: relay.url, now: Date.now() + 60_000 });
    expect(stats.sent).toBe(1);
    const sqlite2 = (
      db2 as unknown as {
        $client: { prepare(sql: string): { get(id: string): { status: string } | undefined } };
      }
    ).$client;
    const row2 = sqlite2
      .prepare('SELECT status FROM feedback_report WHERE id = ?')
      .get('rep-persist-001');
    expect(row2?.status).toBe('sent');
  });

  test('retryable upstream failures back off without blocking sibling reports and clear leases on timeout', async () => {
    const relay = await startFakeRelay();
    const s = bootServer({
      authToken: AUTH_TOKEN,
      feedbackEndpoint: relay.url,
      feedbackSyncTimeoutMs: 200,
    });
    const tick = await loadOutboxTick();

    // Case A: 503 failure -> queued with future backoff; sibling B still delivers immediately.
    relay.failNext.count = 1;
    const a = await postFeedback(s, {
      message: 'report A transient failure',
      reportId: 'rep-backoff-A1',
      includeLogs: false,
    });
    expect(a.status).toBe(201);
    expect(a.json.status).toBe('queued');
    const rowA = queryOutbox(s.db, 'rep-backoff-A1');
    expect(rowA?.nextAttemptAt ?? 0).toBeGreaterThan(Date.now());
    expect(rowA?.leaseUntil).toBeNull();

    const earlyTick = await tick({ db: s.db, endpoint: relay.url });
    expect(earlyTick.attempted).toBe(0);
    expect(relay.received.length).toBe(1);

    const b = await postFeedback(s, {
      message: 'sibling report B',
      reportId: 'rep-backoff-B1',
      includeLogs: false,
    });
    expect(b.json.status).toBe('sent');
    expect(relay.received.length).toBe(2);

    // Manual retry with the same reportId skips backoff and succeeds now.
    const manualRetry = await postFeedback(s, {
      message: 'report A manual retry',
      reportId: 'rep-backoff-A1',
      includeLogs: false,
    });
    expect(manualRetry.json.status).toBe('sent');
    expect(relay.received.length).toBe(3);

    // Case B: hung upstream times out into queued with lease cleared, then recovers on scheduled tick.
    relay.mode.current = 'hang';
    const t = await postFeedback(s, {
      message: 'upstream hangs forever',
      reportId: 'rep-timeout-01',
      includeLogs: false,
    });
    expect(t.status).toBe(201);
    expect(t.json.status).toBe('queued');
    const rowT = queryOutbox(s.db, 'rep-timeout-01');
    expect(rowT?.leaseUntil).toBeNull();
    expect(rowT?.lastError).toBeTruthy();

    relay.mode.current = 'ok';
    const late = await tick({ db: s.db, endpoint: relay.url, now: Date.now() + 60_000 });
    expect(late.sent).toBe(1);
    expect((await getStatusRow(s, 'rep-timeout-01')).body?.status).toBe('sent');
  });

  test('rate_limited 429 from relay is retried (queued) rather than rejected', async () => {
    const relay = await startFakeRelay();
    relay.mode.current = '429';
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    const res = await postFeedback(s, {
      message: 'relay rate limited',
      reportId: 'rep-429-00001',
      includeLogs: false,
    });
    expect(res.status).toBe(201);
    expect(res.json.status).toBe('queued');
    expect(queryOutbox(s.db, 'rep-429-00001')?.status).toBe('queued');
  });

  test('real CLI feedback submit and feedback status --json work against a live HTTP server', async () => {
    const relay = await startFakeRelay();
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    const httpSrv = await startAppHttpServer(s);
    cleanups.push(() => httpSrv.close());
    const env = { CAIRN_HOST: httpSrv.baseUrl, CAIRN_TOKEN: AUTH_TOKEN };

    let submitOut = '';
    let submitErr = '';
    const submitCode = await runTaskCliCommand(
      [
        'feedback',
        'submit',
        '--message',
        'Feedback via CLI end to end',
        '--report-id',
        'cli-e2e-000001',
        '--include-logs',
        'false',
        '--json',
      ],
      {
        command: 'cairn',
        env,
        writeOut: (chunk) => {
          submitOut += chunk;
        },
        writeErr: (chunk) => {
          submitErr += chunk;
        },
      },
    );
    expect(submitCode, `out: ${submitOut} stderr: ${submitErr}`).toBe(0);
    const submitJson = JSON.parse(submitOut) as Record<string, unknown>;
    expect(submitJson.reportId).toBe('cli-e2e-000001');
    expect(submitJson.status).toBe('sent');

    let statusOut = '';
    let statusErr = '';
    const statusCode = await runTaskCliCommand(
      ['feedback', 'status', '--id', 'cli-e2e-000001', '--json'],
      {
        command: 'cairn',
        env,
        writeOut: (chunk) => {
          statusOut += chunk;
        },
        writeErr: (chunk) => {
          statusErr += chunk;
        },
      },
    );
    expect(statusCode, `out: ${statusOut} stderr: ${statusErr}`).toBe(0);
    const statusJson = JSON.parse(statusOut) as Record<string, unknown>;
    expect(statusJson.reportId).toBe('cli-e2e-000001');
    expect(statusJson.status).toBe('sent');
    expect(statusJson.issueNumber).toBe(4321);
    console.log(`CLI_SUBMIT_STDOUT=${submitOut.trim()}`);
    console.log(`CLI_STATUS_STDOUT=${statusOut.trim()}`);
  });

  test('persists sanitized attachments in outbox and preserves them across idempotent retry', async () => {
    const relay = await startFakeRelay();
    relay.failNext.count = 1;
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    s.ctx.feedbackFetch = fetch;

    const payload = {
      reportId: 'att-retry-000001',
      message: 'Bug with attached screenshot and clip',
      includeLogs: false,
      attachments: [
        {
          attachmentId: 'att_shot_1',
          fileName: `/Users/alice/Desktop/shot_${['ghp_', '1234567890abcdef', 'ghij1234567890abcdef'].join('')}.png`,
          mimeType: 'image/png',
          sizeBytes: 42_500,
          kind: 'image',
          url: 'https://media.example.com/shot.png',
        },
        {
          attachmentId: 'att_clip_2',
          fileName: 'repro.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 1_500_000,
          kind: 'video',
        },
      ],
    };

    const first = await postFeedback(s, payload);
    expect(first.status).toBe(201);
    expect(first.json.status).toBe('queued');
    expect(relay.received).toHaveLength(1);

    const retry = await postFeedback(s, payload);
    expect(retry.status).toBe(201);
    expect(retry.json.status).toBe('sent');
    expect(Number(retry.json.issueNumber)).toBeGreaterThan(0);
    expect(relay.received).toHaveLength(2);

    const delivered = relay.received[1]?.body.attachments as Array<{
      attachmentId?: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      kind: string;
      url?: string;
    }>;
    expect(Array.isArray(delivered)).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]?.fileName).not.toContain('/Users/alice');
    expect(delivered[0]?.fileName).not.toContain('ghp_1234567890');
    expect(delivered[0]?.url).toBe('https://media.example.com/shot.png');
    expect(delivered[1]?.fileName).toBe('repro.mp4');
    expect(delivered[1]?.kind).toBe('video');
  });
});
