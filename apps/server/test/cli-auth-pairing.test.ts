import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACCESS_TOKEN_FILE_NAME,
  BROWSER_AUTH_HEADER,
  DEVICE_TOKEN_PREFIX,
  formatAccessTokenFile,
  OWNER_PASSWORD_PATH,
  PAIRING_CODE_TTL_MS,
} from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { pairedDevice } from '../src/db/schema.js';
import { createServerLogger } from '../src/lib/logger.js';
import { issuePairingGrant } from '../src/services/machines/paired-devices.js';
import { bootServer } from './helpers.js';

vi.setConfig({ testTimeout: 40_000 });

const OWNER_TOKEN = 'cairn-owner-cli-pairing-6044-0123456789abcdef';
const REMOTE_ORIGIN = 'https://cairn.example.com';

const tempDirs: string[] = [];
const dbHandles: Array<{ close(): void }> = [];

afterEach(() => {
  for (const handle of dbHandles.splice(0)) handle.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempHome(token = OWNER_TOKEN): string {
  const home = makeTestTempDir('cairn-cli-pair-6044-');
  tempDirs.push(home);
  writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile(token), { mode: 0o600 });
  return home;
}

async function runServerCli(
  args: string[],
  home: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CAIRN_HOME: home,
    PORT: '0',
    HOST: '127.0.0.1',
    ...extraEnv,
  };
  delete env.CAIRN_TOKEN;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: join(import.meta.dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve(null);
    }, 20_000);
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  return { code, stdout, stderr };
}

function captureLogger(): { logger: ReturnType<typeof createServerLogger>; entries: string[] } {
  const entries: string[] = [];
  const logger = createServerLogger(
    [],
    { level: 'debug' },
    {
      write(msg: string) {
        entries.push(msg);
      },
    },
  );
  return { logger, entries };
}

function pairRequest(
  app: {
    request: (
      input: string | URL,
      init?: RequestInit,
      env?: Record<string, unknown>,
    ) => Response | Promise<Response>;
  },
  body: Record<string, unknown>,
  peerIp = '203.0.113.10',
): Promise<Response> {
  return Promise.resolve(
    app.request(
      `${REMOTE_ORIGIN}/api/remote/pair`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
          'sec-fetch-site': 'same-origin',
          origin: REMOTE_ORIGIN,
          'x-forwarded-for': peerIp,
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'cairn.example.com',
        },
        body: JSON.stringify(body),
      },
      { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
    ),
  );
}

describe('CLI one-time pairing and web-less auth (#6044)', () => {
  test('cairn pair --json mints a single-use code that pairs a fresh Mac, authorizes a runner, and revokes on signout', async () => {
    const home = createTempHome();
    const cli = await runServerCli(['pair', '--json'], home);
    expect(cli.code, cli.stderr).toBe(0);
    const issued = JSON.parse(cli.stdout) as {
      id: string;
      code: string;
      expiresAt: number;
      ttlSeconds: number;
      environmentId: string;
    };
    expect(issued.code.length).toBeGreaterThanOrEqual(24);
    expect(issued.ttlSeconds).toBe(Math.floor(PAIRING_CODE_TTL_MS / 1000));
    expect(issued.environmentId).toMatch(/^[0-9a-f-]{36}$/);

    const opened = openDbWithHandle(join(home, 'server', 'server.db'));
    dbHandles.push(opened);
    const { logger, entries } = captureLogger();
    const srv = bootServer({
      db: opened.db,
      homeDir: home,
      dataDir: join(home, 'server'),
      authToken: OWNER_TOKEN,
      loopbackOwner: false,
      webOrigin: REMOTE_ORIGIN,
      trustedProxies: new Set(['127.0.0.1']),
      logger,
      remote: { environmentId: issued.environmentId, listenHost: '127.0.0.1', listenPort: 8787 },
    });

    const pairedRes = await pairRequest(srv.app, {
      code: issued.code,
      name: 'Fresh Mac',
      environmentId: issued.environmentId,
    });
    expect(pairedRes.status).toBe(201);
    expect(pairedRes.headers.get('cache-control')).toBe('no-store');
    const paired = (await pairedRes.json()) as {
      token: string;
      deviceId: string;
      environmentId: string;
    };
    expect(paired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);

    const replayRes = await pairRequest(srv.app, {
      code: issued.code,
      name: 'Replay Mac',
      environmentId: issued.environmentId,
    });
    expect(replayRes.status).toBe(401);
    expect(srv.db.select().from(pairedDevice).all()).toHaveLength(1);

    const deviceHeaders = { authorization: `Bearer ${paired.token}` };
    const startRes = await srv.app.request(`${REMOTE_ORIGIN}/api/machine/enroll/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Mac Studio Runner' }),
    });
    expect(startRes.status).toBe(200);
    const enrollment = (await startRes.json()) as {
      enrollId: string;
      code: string;
      pollSecret: string;
    };

    const listRes = await srv.app.request(
      `${REMOTE_ORIGIN}/api/teams/${srv.team.id}/machine-enrollments`,
      { headers: deviceHeaders },
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { enrollments: Array<{ enrollId: string }> };
    expect(listed.enrollments.some((e) => e.enrollId === enrollment.enrollId)).toBe(true);

    const confirmRes = await srv.app.request(`${REMOTE_ORIGIN}/api/machine/enroll/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...deviceHeaders },
      body: JSON.stringify({ code: enrollment.code }),
    });
    expect(confirmRes.status).toBe(200);

    const pollRes = await srv.app.request(`${REMOTE_ORIGIN}/api/machine/enroll/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enrollId: enrollment.enrollId, pollSecret: enrollment.pollSecret }),
    });
    expect(((await pollRes.json()) as { status: string }).status).toBe('authorized');

    const signoutRes = await srv.app.request(`${REMOTE_ORIGIN}/api/auth/signout?revokeDevice=1`, {
      method: 'POST',
      headers: { ...deviceHeaders, [BROWSER_AUTH_HEADER]: '1', 'sec-fetch-site': 'same-origin' },
    });
    expect(signoutRes.status).toBe(204);

    const afterSignout = await srv.app.request(`${REMOTE_ORIGIN}/api/projects`, {
      headers: deviceHeaders,
    });
    expect(afterSignout.status).toBe(401);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(issued.code);
    expect(serializedLogs).not.toContain(paired.token);
  });

  test('rejects expired pairing codes without creating a device', async () => {
    const srv = bootServer({
      authToken: OWNER_TOKEN,
      loopbackOwner: false,
      webOrigin: REMOTE_ORIGIN,
      trustedProxies: new Set(['127.0.0.1']),
      remote: { environmentId: 'env-expired-6044', listenHost: '127.0.0.1', listenPort: 8787 },
    });
    const expiredGrant = issuePairingGrant(srv.db, Date.now() - PAIRING_CODE_TTL_MS - 1_000);
    const res = await pairRequest(srv.app, { code: expiredGrant.code, name: 'Expired Mac' });
    expect(res.status).toBe(401);
    expect(srv.db.select().from(pairedDevice).all()).toHaveLength(0);
  });

  test('rate-limits repeated wrong pairing codes per peer without blocking other peers or logging codes', async () => {
    const { logger, entries } = captureLogger();
    const srv = bootServer({
      authToken: OWNER_TOKEN,
      loopbackOwner: false,
      webOrigin: REMOTE_ORIGIN,
      trustedProxies: new Set(['127.0.0.1']),
      logger,
      remote: { environmentId: 'env-ratelimit-6044', listenHost: '127.0.0.1', listenPort: 8787 },
    });
    const valid = issuePairingGrant(srv.db);
    const badCode = 'wrong-pairing-code-secret-6044';

    for (let i = 0; i < 10; i++) {
      const res = await pairRequest(srv.app, { code: badCode, name: 'Attacker' }, '198.51.100.20');
      expect(res.status).toBe(401);
    }

    const blocked = await pairRequest(
      srv.app,
      { code: valid.code, name: 'Attacker Retry' },
      '198.51.100.20',
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('cache-control')).toBe('no-store');

    const otherPeer = await pairRequest(
      srv.app,
      { code: valid.code, name: 'Legit Mac' },
      '198.51.100.21',
    );
    expect(otherPeer.status).toBe(201);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(badCode);
    expect(serializedLogs).not.toContain(valid.code);
  });

  test('POST /api/auth/password supports direct device token minting via deviceName while preserving 204 default', async () => {
    const home = createTempHome();
    const password = ['test', 'owner', 'password', '6044'].join('-');
    writeOwnerPassword(home, password);
    const { logger, entries } = captureLogger();
    const srv = bootServer({
      homeDir: home,
      authToken: OWNER_TOKEN,
      loopbackOwner: false,
      webOrigin: REMOTE_ORIGIN,
      logger,
    });

    const browserRes = await srv.app.request(`${REMOTE_ORIGIN}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
        origin: REMOTE_ORIGIN,
      },
      body: JSON.stringify({ password }),
    });
    expect(browserRes.status).toBe(204);

    const nativeRes = await srv.app.request(`${REMOTE_ORIGIN}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
        origin: REMOTE_ORIGIN,
      },
      body: JSON.stringify({ password, deviceName: 'Fresh MacBook Pro' }),
    });
    expect(nativeRes.status).toBe(201);
    expect(nativeRes.headers.get('cache-control')).toBe('no-store');
    const minted = (await nativeRes.json()) as { token: string; deviceId: string };
    expect(minted.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);

    const authed = await srv.app.request(`${REMOTE_ORIGIN}/api/projects`, {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(authed.status).toBe(200);

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(password);
    expect(serializedLogs).not.toContain(minted.token);
  });

  test('cairn pair refuses when CAIRN_AUTH=off and rejects unknown flags', async () => {
    const home = createTempHome();
    const authOff = await runServerCli(['pair'], home, { CAIRN_AUTH: 'off' });
    expect(authOff.code).toBe(1);
    expect(authOff.stderr).toContain('CAIRN_AUTH');

    const badFlag = await runServerCli(['pair', '--bogus'], home);
    expect(badFlag.code).toBe(1);
    expect(badFlag.stderr).toContain('--bogus');
  });
});
