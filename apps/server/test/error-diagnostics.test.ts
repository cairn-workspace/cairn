import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, test } from 'vitest';
import { createErrorDiagnosticsRing } from '../src/lib/error-diagnostics.js';
import { createServerLogger } from '../src/lib/logger.js';
import { bootServer } from './helpers.js';

const OWNER = 'diag-secret-owner-token-999';

test('error diagnostics ring caps at 200 entries, preserves newest-first order, attaches breadcrumbs, and redacts secrets', () => {
  const ring = createErrorDiagnosticsRing({ secrets: [OWNER] });

  ring.recordBreadcrumb({
    category: 'action',
    method: 'POST',
    path: '/api/projects',
    status: 201,
    message: `created with ${OWNER}`,
  });

  for (let i = 1; i <= 205; i += 1) {
    ring.recordError({
      source: 'server',
      level: i % 2 === 0 ? 'warn' : 'error',
      message: `failure #${i} token=${OWNER}`,
      stack: `Error: boom ${OWNER}\n    at handler.ts:${i}:1`,
    });
  }

  const snap = ring.snapshot({ limit: 200 });
  expect(snap.capacity).toEqual({ errors: 200, breadcrumbs: 200 });
  expect(snap.totalRecorded).toBe(205);
  expect(snap.errors).toHaveLength(200);
  expect(snap.errors[0]?.message).toContain('failure #205');
  expect(snap.errors[0]?.message).not.toContain(OWNER);
  expect(snap.errors[0]?.stack).not.toContain(OWNER);
  expect(snap.errors[199]?.message).toContain('failure #6');
  expect(snap.errors[0]?.breadcrumbs).toHaveLength(1);
  expect(snap.errors[0]?.breadcrumbs[0]?.message).not.toContain(OWNER);

  const warnOnly = ring.snapshot({ limit: 10, level: 'warn' });
  expect(warnOnly.errors).toHaveLength(10);
  expect(warnOnly.errors.every((entry) => entry.level === 'warn')).toBe(true);
});

test('GET /api/diagnostics/errors enforces auth and returns captured 500 errors with preceding HTTP breadcrumbs', async () => {
  const { app } = bootServer({ authToken: OWNER });
  app.get('/api/_test/boom', () => {
    throw new Error(`unexpected db crash with ${OWNER}`);
  });

  const unauth = await app.request('/api/diagnostics/errors');
  expect(unauth.status).toBe(401);

  const authHeaders = { authorization: `Bearer ${OWNER}` };

  const okResp = await app.request('/api/bootstrap', { headers: authHeaders });
  expect(okResp.status).toBe(200);

  const boomResp = await app.request('/api/_test/boom', { headers: authHeaders });
  expect(boomResp.status).toBe(500);
  const boomJson = (await boomResp.json()) as { error: string; errorId?: string };
  expect(boomJson.error).toBe('Internal server error');
  expect(typeof boomJson.errorId).toBe('string');

  const diagResp = await app.request('/api/diagnostics/errors?limit=10', {
    headers: authHeaders,
  });
  expect(diagResp.status).toBe(200);
  const diag = (await diagResp.json()) as {
    errors: Array<{
      id: string;
      source: string;
      level: string;
      message: string;
      path?: string;
      status?: number;
      breadcrumbs: Array<{ path?: string; method?: string; status?: number }>;
    }>;
    breadcrumbs: Array<{ path?: string }>;
    capacity: { errors: number; breadcrumbs: number };
    totalRecorded: number;
  };

  expect(diag.capacity).toEqual({ errors: 200, breadcrumbs: 200 });
  expect(diag.totalRecorded).toBeGreaterThanOrEqual(1);
  const captured = diag.errors.find((entry) => entry.id === boomJson.errorId);
  expect(captured).toBeDefined();
  expect(captured?.source).toBe('http');
  expect(captured?.level).toBe('error');
  expect(captured?.path).toBe('/api/_test/boom');
  expect(captured?.status).toBe(500);
  expect(captured?.message).toContain('unexpected db crash');
  expect(captured?.message).not.toContain(OWNER);
  expect(captured?.breadcrumbs.some((b) => b.path === '/api/bootstrap' && b.status === 200)).toBe(
    true,
  );
  expect(diag.breadcrumbs.some((b) => b.path === '/api/diagnostics/errors')).toBe(false);

  const badLimit = await app.request('/api/diagnostics/errors?limit=abc', {
    headers: authHeaders,
  });
  expect(badLimit.status).toBe(400);

  const badLevel = await app.request('/api/diagnostics/errors?level=fatal', {
    headers: authHeaders,
  });
  expect(badLevel.status).toBe(400);
});

test('createServerLogger forwards redacted warn and error events into the diagnostics ring', () => {
  const diagnostics = createErrorDiagnosticsRing({ secrets: [OWNER] });
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  const logger = createServerLogger([OWNER], { level: 'info' }, sink, diagnostics);

  logger.info('routine info should not be stored');
  logger.warn({ component: 'git-sync' }, `slow push with ${OWNER}`);
  logger.error({ component: 'oauth' }, `refresh failed for ${OWNER}`);

  const snap = diagnostics.snapshot({ limit: 10 });
  expect(snap.errors).toHaveLength(2);
  expect(snap.errors[0]?.level).toBe('error');
  expect(snap.errors[0]?.component).toBe('oauth');
  expect(snap.errors[0]?.message).not.toContain(OWNER);
  expect(snap.errors[1]?.level).toBe('warn');
  expect(snap.errors[1]?.component).toBe('git-sync');
  expect(snap.errors[1]?.message).not.toContain(OWNER);
});

test('createServerLogger preserves redacted error, err, and context ids in diagnostics and structured-errors.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-logger-struct-'));
  const eventLog = join(dir, 'structured-errors.jsonl');
  const prevEnv = process.env.CAIRN_SERVER_ERROR_EVENT_LOG;
  process.env.CAIRN_SERVER_ERROR_EVENT_LOG = eventLog;
  try {
    const diagnostics = createErrorDiagnosticsRing({ secrets: [OWNER] });
    const sink = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const logger = createServerLogger([OWNER], { level: 'info' }, sink, diagnostics);

    logger.warn(
      { threadId: 'chief-a', error: `Isolated account dir missing (${OWNER})` },
      'coordinator thread prewarm failed',
    );
    logger.error(
      { threadId: 'chief-b', err: new Error(`ACP exit 1 token=${OWNER}`) },
      'coordinator turn failed',
    );

    const snap = diagnostics.snapshot({ limit: 10 });
    expect(snap.errors).toHaveLength(2);
    const diagTurn = snap.errors[0];
    const diagPrewarm = snap.errors[1];
    expect(diagPrewarm?.message).toContain('coordinator thread prewarm failed');
    expect(diagPrewarm?.message).toContain('Isolated account dir missing');
    expect(diagPrewarm?.message).toContain('threadId=chief-a');
    expect(diagPrewarm?.message).not.toContain('chief-b');
    expect(diagPrewarm?.message).not.toContain(OWNER);
    expect(diagTurn?.message).toContain('coordinator turn failed');
    expect(diagTurn?.message).toContain('ACP exit 1');
    expect(diagTurn?.message).toContain('threadId=chief-b');
    expect(diagTurn?.message).not.toContain('chief-a');
    expect(diagTurn?.message).not.toContain(OWNER);

    const lines = readFileSync(eventLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { level: string; message: string });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.level).toBe('warn');
    expect(lines[0]?.message).toContain('coordinator thread prewarm failed');
    expect(lines[0]?.message).toContain('Isolated account dir missing');
    expect(lines[0]?.message).toContain('threadId=chief-a');
    expect(lines[0]?.message).not.toContain('chief-b');
    expect(lines[0]?.message).not.toContain(OWNER);
    expect(lines[1]?.level).toBe('error');
    expect(lines[1]?.message).toContain('coordinator turn failed');
    expect(lines[1]?.message).toContain('ACP exit 1');
    expect(lines[1]?.message).toContain('threadId=chief-b');
    expect(lines[1]?.message).not.toContain('chief-a');
    expect(lines[1]?.message).not.toContain(OWNER);
  } finally {
    if (prevEnv === undefined) delete process.env.CAIRN_SERVER_ERROR_EVENT_LOG;
    else process.env.CAIRN_SERVER_ERROR_EVENT_LOG = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
