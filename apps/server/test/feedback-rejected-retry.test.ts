import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import * as feedbackService from '../src/services/system/feedback.js';
import { bootServer, ownerHeaders } from './helpers.js';

const AUTH_TOKEN = 'feedback-retry-test-token-0123456789';
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function startScriptedRelay(script: Array<'413' | '201'>) {
  const received: Array<{ reportId?: string; message: string }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        reportId?: string;
        message?: string;
      };
      received.push({ reportId: body.reportId, message: body.message ?? '' });
      const step = script.shift() ?? '201';
      if (step === '413') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated upstream rejection' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          id: 'cairn-workspace/cairn#4322',
          issueUrl: 'https://github.com/cairn-workspace/cairn/issues/4322',
          issueNumber: 4322,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/submit`;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url, received };
}

async function post(
  s: { app: { request: (p: string, i?: RequestInit) => Promise<Response> | Response } },
  body: Record<string, unknown>,
) {
  const res = await s.app.request('/api/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...ownerHeaders(AUTH_TOKEN) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe('feedback rejected report retry semantics', () => {
  test('explicit user retry re-delivers a rejected row with the same reportId and resolves to sent', async () => {
    const relay = await startScriptedRelay(['413', '201']);
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    const body = {
      message: 'FLAKY notification click fails',
      includeLogs: false,
      reportId: 'rep-retry-0001',
    };

    const first = await post(s, body);
    expect(first.status).toBe(422);
    expect(first.json.status).toBe('rejected');
    expect(first.json.code).toBe('payload_too_large');

    const second = await post(s, body);
    expect(second.status).toBe(201);
    expect(second.json.status).toBe('sent');
    expect(second.json.issueNumber).toBe(4322);
    expect(second.json.reportId).toBe('rep-retry-0001');
    expect(relay.received).toHaveLength(2);
    expect(relay.received[0]?.reportId).toBe('rep-retry-0001');
    expect(relay.received[1]?.reportId).toBe('rep-retry-0001');

    const row = (
      s.db as unknown as {
        $client: {
          prepare(sql: string): {
            get(
              id: string,
            ): { status: string; attempts: number; lastError: string | null } | undefined;
          };
        };
      }
    ).$client
      .prepare('SELECT status, attempts, "lastError" FROM feedback_report WHERE id = ?')
      .get('rep-retry-0001');
    expect(row?.status).toBe('sent');
    expect(row?.attempts).toBe(2);
    expect(row?.lastError).toBeNull();
  });

  test('background outbox tick never auto-retries rejected rows', async () => {
    const relay = await startScriptedRelay(['413']);
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });

    const first = await post(s, {
      message: 'Too large payload',
      includeLogs: false,
      reportId: 'rep-noauto-0001',
    });
    expect(first.status).toBe(422);

    const runTick = (
      feedbackService as unknown as {
        runFeedbackOutboxTick?: (i: Record<string, unknown>) => Promise<{ attempted: number }>;
      }
    ).runFeedbackOutboxTick;
    expect(typeof runTick).toBe('function');
    const tick = await runTick!({
      db: s.db,
      endpoint: relay.url,
      now: Date.now() + 3_600_000,
    });
    expect(tick.attempted).toBe(0);
    expect(relay.received).toHaveLength(1);
  });

  test('replaying a reportId keeps binding to the original stored payload', async () => {
    const relay = await startScriptedRelay(['413', '201']);
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });

    const first = await post(s, {
      message: 'Original message',
      includeLogs: false,
      reportId: 'rep-bind-000001',
    });
    expect(first.status).toBe(422);
    expect(first.json.code).toBe('payload_too_large');

    const replay = await post(s, {
      message: 'Different text under same key',
      includeLogs: false,
      reportId: 'rep-bind-000001',
    });
    expect(replay.status).toBe(201);
    expect(replay.json.reportId).toBe('rep-bind-000001');
    expect(relay.received).toHaveLength(2);
    expect(relay.received[1]?.message).toBe('Original message');
  });
});
