import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCESS_TOKEN_FILE_NAME, parseAccessTokenFile } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import { startDesktopHostServer } from '../src/machine/desktop-host/service.js';

describe('desktop-host local server owner token bridge (#8138)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test('returns authToken on /host/boot and forwards it to local presence/drain calls without leaking it on SSE boot events', {
    timeout: 20_000,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-auth-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const observedAuthPath = join(dir, 'auth-headers.jsonl');
    const serverEntry = join(dir, 'server.mjs');
    writeFileSync(
      serverEntry,
      `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  appendFileSync(${JSON.stringify(observedAuthPath)}, JSON.stringify({
    path: req.url,
    auth: req.headers.authorization ?? null,
  }) + '\\n');
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/server/version') {
    res.end(JSON.stringify({ version: '0.2.3' }));
    return;
  }
  if (req.url === '/api/server/drain-status') {
    res.end(JSON.stringify({ total: 2 }));
    return;
  }
  if (req.url?.includes('/presence')) {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'not found' }));
});
server.listen(Number(process.env.PORT), process.env.HOST || '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
      'utf8',
    );

    const paths = resolveDesktopHostPaths({
      env: { CAIRN_DESKTOP_DATA_DIR: dir },
      serverEntry,
      runnerEntry: join(dir, 'no-runner.mjs'),
    });
    const host = await startDesktopHostServer({
      paths,
      platform: 'linux',
      localOnly: true,
      autoBoot: false,
    });
    cleanups.push(() => host.close());

    const sseEvents: Array<{ event: string; data: unknown }> = [];
    cleanups.push(host.controller.subscribe((event, data) => sseEvents.push({ event, data })));

    const reqJson = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${host.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${host.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const booted = await reqJson('POST', '/host/boot/retry');
    expect(booted.status).toBe(200);
    expect(booted.json.serverRunning).toBe(true);

    const diskToken = parseAccessTokenFile(readFileSync(join(dir, ACCESS_TOKEN_FILE_NAME), 'utf8'));
    expect(diskToken).toMatch(/^[0-9a-f]{64}$/);
    const tokenValue = diskToken ?? '';
    expect(booted.json.authToken).toBe(tokenValue);

    const bootGet = await reqJson('GET', '/host/boot');
    expect(bootGet.status).toBe(200);
    expect(bootGet.json.authToken).toBe(tokenValue);

    // SSE / bootState payloads must never broadcast the owner token.
    expect(JSON.stringify(host.controller.bootState())).not.toContain(tokenValue);
    expect(JSON.stringify(sseEvents)).not.toContain(tokenValue);

    const drainTarget = await host.controller.localDrainTarget();
    expect(drainTarget?.token).toBe(tokenValue);

    const pushed = await reqJson('POST', '/host/presence/push', { teamId: 'team-1' });
    expect(pushed.status).toBe(200);
    expect(pushed.json.ok).toBe(true);

    const health = await reqJson('GET', '/health');
    expect(health.status).toBe(200);
    expect(health.json.localServerInFlight).toBe(2);

    const seen = readFileSync(observedAuthPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { path: string; auth: string | null });
    expect(
      seen.some(
        (e) => e.path === '/api/teams/team-1/presence' && e.auth === `Bearer ${tokenValue}`,
      ),
    ).toBe(true);
    expect(
      seen.some((e) => e.path === '/api/server/drain-status' && e.auth === `Bearer ${tokenValue}`),
    ).toBe(true);
  });
});
