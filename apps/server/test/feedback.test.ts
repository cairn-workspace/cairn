import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { feedbackSubmitResponseSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { bootServer, ownerHeaders } from './helpers.js';

const AUTH_TOKEN = 'feedback-route-test-token-0123456789abcdef';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function authHeaders(token = AUTH_TOKEN): Record<string, string> {
  return { 'content-type': 'application/json', ...ownerHeaders(token) };
}

function selectFeedbackRow(
  db: unknown,
  id: string,
): { id: string; status: string; payload: string } | undefined {
  const sqlite = (
    db as unknown as {
      $client: {
        prepare(sql: string): { get(rowId: string): Record<string, unknown> | undefined };
      };
    }
  ).$client;
  return sqlite.prepare('SELECT id, status, payload FROM feedback_report WHERE id = ?').get(id) as
    | { id: string; status: string; payload: string }
    | undefined;
}

describe('POST /api/feedback route and SQLite persistence', () => {
  test('persists a sanitized report in SQLite outbox and returns queued status when delivery is disabled', async () => {
    const homeDir = tempDir('cairn-fb-home-');
    mkdirSync(join(homeDir, 'logs'), { recursive: true });
    writeFileSync(
      join(homeDir, 'logs', 'app.log'),
      `boot ok with ${AUTH_TOKEN} on /Users/testuser/proj\n`,
    );

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: null });
    s.ctx.homeDir = homeDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        message: `crash on C:\\Users\\alice with ${AUTH_TOKEN}`,
        route: '/tasks/abc',
        errorSummary: 'MCP helper failed to start',
        includeLogs: true,
        reportId: 'cli-test-0001',
      }),
    });
    expect(res.status).toBe(201);
    const parsed = feedbackSubmitResponseSchema.parse(await res.json());
    expect(parsed.reportId).toBe('cli-test-0001');
    expect(parsed.status).toBe('queued');
    expect(parsed.id).toBe('cli-test-0001');

    const row = selectFeedbackRow(s.db, 'cli-test-0001');
    expect(row).toBeDefined();
    expect(row?.status).toBe('queued');
    const rawPayload = row?.payload ?? '';
    expect(rawPayload).not.toContain(AUTH_TOKEN);
    expect(rawPayload).not.toContain('C:\\Users\\alice');
    expect(rawPayload).not.toContain('/Users/testuser');
    const payload = JSON.parse(rawPayload) as { message: string; logs?: string };
    expect(payload.message).toContain('[REDACTED]');
    expect(payload.logs).toContain('app.log');
    expect(payload.logs).not.toContain(AUTH_TOKEN);
    expect(existsSync(join(s.ctx.dataDir, 'feedback.jsonl'))).toBe(false);
  });

  test('rejects malformed body with 400 and unauthenticated calls with 401', async () => {
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: null });
    const bad = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ message: '   ' }),
    });
    expect(bad.status).toBe(400);

    const empty = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ message: 'valid', reportId: 'bad id with spaces' }),
    });
    expect(empty.status).toBe(400);

    const unauth = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'should not persist' }),
    });
    expect(unauth.status).toBe(401);
  });

  test('caller rate limit returns 429 after 20 submissions in a minute window', async () => {
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: null });
    let lastStatus = 0;
    for (let i = 0; i < 21; i++) {
      const res = await s.app.request('/api/feedback', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ message: `report number ${i}`, includeLogs: false }),
      });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });
});
