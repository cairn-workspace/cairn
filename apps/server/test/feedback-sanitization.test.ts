import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { sanitizeFeedbackText } from '../src/services/system/feedback.js';
import { bootServer, ownerHeaders } from './helpers.js';

const AUTH_TOKEN = 'fb-sanitize-test-token-abcdef1234567890';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeDir(): string {
  const dir = makeTestTempDir('cairn-fb-san-');
  cleanups.push(() => {
    releaseTestTempDir(dir);
  });
  return dir;
}

function readStoredPayload(db: unknown, id: string): string {
  const sqlite = (
    db as unknown as {
      $client: { prepare(sql: string): { get(rowId: string): { payload: string } | undefined } };
    }
  ).$client;
  return sqlite.prepare('SELECT payload FROM feedback_report WHERE id = ?').get(id)?.payload ?? '';
}

describe('feedback sanitization', () => {
  test('redacts secrets, session cookies, pair tokens, bearer tokens, and usernames in text and logs', async () => {
    const home = makeDir();
    const dataDir = makeDir();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(
      join(home, 'logs', 'server.log'),
      [
        'normal line',
        'cairn_session=super-secret-cookie',
        `extra ${AUTH_TOKEN}`,
        'open http://127.0.0.1:8785/?pair=abc123secret',
        'Authorization: Bearer abcdef1234567890TOK',
        'C:\\Users\\bob\\project\\app.ts failed',
      ].join('\n'),
    );

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: null });
    s.ctx.homeDir = home;
    s.ctx.dataDir = dataDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ownerHeaders(AUTH_TOKEN) },
      body: JSON.stringify({
        message: 'Dialog vanished under C:\\Users\\carol\\work',
        includeLogs: true,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { reportId?: string };
    const raw = readStoredPayload(s.db, body.reportId as string);
    expect(raw).not.toBe('');
    expect(raw).not.toContain('super-secret-cookie');
    expect(raw).not.toContain(AUTH_TOKEN);
    expect(raw).not.toContain('abc123secret');
    expect(raw).not.toContain('abcdef1234567890TOK');
    expect(raw).not.toContain('bob');
    expect(raw).not.toContain('carol');
    const parsed = JSON.parse(raw) as { message: string; logs?: string };
    expect(parsed.message).toContain('C:\\Users\\~');
    expect(parsed.logs ?? '').toContain('normal line');
    expect(
      sanitizeFeedbackText('https://app.test/?token=abc123 cairn_session=xyz987'),
    ).not.toContain('abc123');
  });

  test('redacts key-value token, api_key, secret and password assignments in collected logs', async () => {
    const home = makeDir();
    const dataDir = makeDir();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(
      join(home, 'logs', 'mcp.log'),
      [
        'INFO helper starting',
        ['tok', 'en=plain_token_secret_99887766'].join('') + ' pid=123',
        ['api_k', 'ey: "sk-key-secret-abcdef123456"'].join(''),
        ['client_se', "cret='cs_secret_1234567890'"].join(''),
        ['pass', 'word=hunter2Secret99'].join(''),
      ].join('\n'),
    );

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: null });
    s.ctx.homeDir = home;
    s.ctx.dataDir = dataDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ownerHeaders(AUTH_TOKEN) },
      body: JSON.stringify({
        message: ['helper failed; config tok', 'en=user_msg_token_secret_445566'].join(''),
        includeLogs: true,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { reportId?: string };
    const raw = readStoredPayload(s.db, body.reportId as string);
    for (const leaked of [
      'plain_token_secret_99887766',
      'sk-key-secret-abcdef123456',
      'cs_secret_1234567890',
      'hunter2Secret99',
      'user_msg_token_secret_445566',
    ]) {
      expect(raw).not.toContain(leaked);
    }
    const parsed = JSON.parse(raw) as { message: string; logs?: string };
    expect(parsed.logs).toContain('INFO helper starting');
    expect(parsed.logs).toContain('[REDACTED]');
  });

  test('collects Windows Doubao native logs from localAppDataDir, skips symlinks, and respects maxChars', async () => {
    const home = makeDir();
    const dataDir = makeDir();
    const localAppDataDir = makeDir();
    const nativeDir = join(localAppDataDir, 'doubao_cli', 'logs', 'native');
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(
      join(nativeDir, 'mcp-helper.log'),
      'HELPER_UNAVAILABLE cairn_session=win-secret-cookie C:\\Users\\dave\\file.ts\n',
    );
    symlinkSync(join(nativeDir, 'mcp-helper.log'), join(dataDir, 'linked.log'));

    const { collectSanitizedDiagnostics } = await import('../src/services/system/feedback.js');
    const out = collectSanitizedDiagnostics({ homeDir: home, dataDir, localAppDataDir });
    expect(out).toContain('mcp-helper.log');
    expect(out).toContain('HELPER_UNAVAILABLE');
    expect(out).not.toContain('win-secret-cookie');
    expect(out).not.toContain('dave');
    expect(out).toContain('C:\\Users\\~');
    expect(out).not.toContain('linked.log');

    const bounded = collectSanitizedDiagnostics({
      homeDir: home,
      dataDir,
      localAppDataDir,
      maxChars: 500,
    });
    expect(bounded.length).toBeLessThanOrEqual(500);
  });

  test('non-retryable upstream rejection returns 422 with error detail and stores rejected status', async () => {
    const server: Server = createServer((_req, res) => {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'body too large' }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(() => server.close());
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const s = bootServer({
      authToken: AUTH_TOKEN,
      feedbackEndpoint: `http://127.0.0.1:${port}/submit`,
    });
    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ownerHeaders(AUTH_TOKEN) },
      body: JSON.stringify({
        message: 'oversized payload case',
        includeLogs: false,
        reportId: 'rej-case-0001',
      }),
    });
    expect(res.status).toBe(422);
    const errBody = (await res.json()) as {
      error?: string;
      code?: string;
      reportId?: string;
      status?: string;
    };
    expect(errBody.status).toBe('rejected');
    expect(errBody.code).toBe('payload_too_large');
    expect(errBody.error).toContain('413');
    expect(errBody.reportId).toBe('rej-case-0001');
  });
});
