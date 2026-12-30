import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { feedbackSubmitBodySchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { bootServer, ownerHeaders } from './helpers.js';

const AUTH_TOKEN = 'fb-client-ctx-token-0123456789abcdef';
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeDir(): string {
  const dir = makeTestTempDir('cairn-fb-ctx-');
  cleanups.push(() => {
    releaseTestTempDir(dir);
  });
  return dir;
}

function authHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', ...ownerHeaders(AUTH_TOKEN) };
}

interface CapturedRelayPayload {
  reportId: string;
  fingerprint: string;
  message: string;
  route: string | null;
  errorSummary: string | null;
  context: { platform: string; arch: string; node: string; appVersion?: string };
  logs?: string;
}

async function startLoopbackRelay(): Promise<{ url: string; received: CapturedRelayPayload[] }> {
  const received: CapturedRelayPayload[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedRelayPayload);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `gh-${received.length}`,
          issueNumber: 9000 + received.length,
          issueUrl: `https://github.com/cairn-workspace/cairn/issues/${9000 + received.length}`,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${addr.port}/feedback`, received };
}

describe('feedbackSubmitBodySchema clientContext and clientLogs', () => {
  test('accepts full clientContext and clientLogs and preserves legacy body parsing', () => {
    const full = feedbackSubmitBodySchema.parse({
      message: 'Desktop window froze',
      route: '/settings',
      errorSummary: 'renderer stall',
      includeLogs: true,
      reportId: 'desktop-win-0001',
      clientContext: {
        platform: 'win32',
        arch: 'x64',
        osVersion: 'Windows 11 24H2',
        appVersion: '0.1.10043',
        channel: 'stable',
      },
      clientLogs: 'WARN window render timeout',
    });
    expect(full.clientContext?.platform).toBe('win32');
    expect(full.clientContext?.arch).toBe('x64');
    expect(full.clientContext?.appVersion).toBe('0.1.10043');
    expect(full.clientLogs).toBe('WARN window render timeout');

    const legacy = feedbackSubmitBodySchema.parse({
      message: 'Legacy CLI report',
      includeLogs: true,
    });
    expect(legacy.message).toBe('Legacy CLI report');
    expect(legacy.clientContext).toBeUndefined();
    expect(legacy.clientLogs).toBeUndefined();
  });

  test('rejects unknown keys, invalid platform values, and oversized clientLogs', () => {
    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'bad platform',
        clientContext: { platform: 'windows', arch: 'x64' },
      }).success,
    ).toBe(false);
    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'extra nested key',
        clientContext: { platform: 'win32', arch: 'x64', extra: 'nope' },
      }).success,
    ).toBe(false);
    expect(
      feedbackSubmitBodySchema.safeParse({ message: 'extra root key', unknownField: 123 }).success,
    ).toBe(false);
    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'too long logs',
        clientLogs: 'x'.repeat(16_001),
      }).success,
    ).toBe(false);
  });
});

describe('POST /api/feedback desktop clientContext and clientLogs delivery', () => {
  test('forwards desktop client platform, arch, appVersion, and re-sanitized clientLogs over loopback HTTP', async () => {
    const relay = await startLoopbackRelay();
    const home = makeDir();
    const dataDir = makeDir();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'logs', 'server-secret.log'), 'SERVER_ONLY_DIAGNOSTIC_MARKER\n');

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    s.ctx.homeDir = home;
    s.ctx.dataDir = dataDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        message: 'Windows tray icon missing',
        route: '/home',
        errorSummary: 'tray init failed',
        includeLogs: true,
        clientContext: {
          platform: 'win32',
          arch: 'x64',
          osVersion: 'Windows 11 24H2',
          appVersion: '0.1.10043',
          channel: 'stable',
        },
        clientLogs: [
          'ERROR failed opening C:\\Users\\alice\\AppData\\Local\\cairn\\nsh.log',
          `DEBUG auth ${['tok', 'en=secret123'].join('')} extra=${AUTH_TOKEN}`,
        ].join('\n'),
      }),
    });

    expect(res.status).toBe(201);
    expect(relay.received).toHaveLength(1);
    const delivered = relay.received[0] as CapturedRelayPayload;
    expect(delivered.context.platform).toBe('win32');
    expect(delivered.context.arch).toBe('x64');
    expect(delivered.context.appVersion).toBe('0.1.10043');
    expect(delivered.context.node).toBe(process.version);
    expect(`${delivered.context.platform}-${delivered.context.arch}`).toBe('win32-x64');
    expect(delivered.message).toBe('Windows tray icon missing');
    expect(delivered.route).toBe('/home');
    expect(delivered.logs).toContain('Client environment: os=Windows 11 24H2, channel=stable');
    expect(delivered.logs).toContain('C:\\Users\\~\\AppData\\Local\\cairn\\nsh.log');
    expect(delivered.logs).not.toContain('alice');
    expect(delivered.logs).not.toContain('secret123');
    expect(delivered.logs).not.toContain(AUTH_TOKEN);
    expect(delivered.logs).not.toContain('SERVER_ONLY_DIAGNOSTIC_MARKER');
    expect(delivered.logs).not.toContain('server-secret.log');
  });

  test('never falls back to server logs when clientContext is present and clientLogs is omitted', async () => {
    const relay = await startLoopbackRelay();
    const home = makeDir();
    const dataDir = makeDir();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'logs', 'server-secret.log'), 'SERVER_ONLY_DIAGNOSTIC_MARKER\n');

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    s.ctx.homeDir = home;
    s.ctx.dataDir = dataDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        message: 'Client without local logs',
        includeLogs: true,
        clientContext: { platform: 'win32', arch: 'arm64' },
      }),
    });

    expect(res.status).toBe(201);
    expect(relay.received).toHaveLength(1);
    const delivered = relay.received[0] as CapturedRelayPayload;
    expect(delivered.context.platform).toBe('win32');
    expect(delivered.context.arch).toBe('arm64');
    expect(delivered.context.appVersion).toBeUndefined();
    expect(delivered.logs).toBeUndefined();
    expect(JSON.stringify(delivered)).not.toContain('SERVER_ONLY_DIAGNOSTIC_MARKER');
  });

  test('legacy regression lock: omits clientContext and still reports server platform and server logs', async () => {
    const relay = await startLoopbackRelay();
    const home = makeDir();
    const dataDir = makeDir();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'logs', 'server-secret.log'), 'SERVER_LEGACY_LOG_LINE\n');

    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    s.ctx.homeDir = home;
    s.ctx.dataDir = dataDir;

    const res = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ message: 'Legacy CLI feedback', includeLogs: true }),
    });

    expect(res.status).toBe(201);
    expect(relay.received).toHaveLength(1);
    const delivered = relay.received[0] as CapturedRelayPayload;
    expect(delivered.context.platform).toBe(process.platform);
    expect(delivered.context.arch).toBe(process.arch);
    expect(delivered.context.appVersion).toBeUndefined();
    expect(delivered.logs).toContain('server-secret.log');
    expect(delivered.logs).toContain('SERVER_LEGACY_LOG_LINE');
  });

  test('keeps feedback fingerprint identical whether clientContext and clientLogs are supplied or not', async () => {
    const relay = await startLoopbackRelay();
    const s = bootServer({ authToken: AUTH_TOKEN, feedbackEndpoint: relay.url });
    const base = {
      message: 'WebSocket disconnect loop',
      route: '/chat',
      errorSummary: 'ERR_WS_CLOSED_1006',
    };

    const resLegacy = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ ...base, includeLogs: false }),
    });
    expect(resLegacy.status).toBe(201);

    const resClient = await s.app.request('/api/feedback', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        ...base,
        includeLogs: true,
        clientContext: {
          platform: 'win32',
          arch: 'x64',
          osVersion: 'Windows 11 24H2',
          appVersion: '0.1.10043',
          channel: 'stable',
        },
        clientLogs: 'WARN ws close code=1006',
      }),
    });
    expect(resClient.status).toBe(201);
    expect(relay.received).toHaveLength(2);
    expect(relay.received[0]?.fingerprint).toBe(relay.received[1]?.fingerprint);
  });
});
