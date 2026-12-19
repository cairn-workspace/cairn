import { createHmac } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  BROWSER_AUTH_HEADER,
  DEVICE_TOKEN_PREFIX,
  LOCAL_PROOF_PATH,
  LOCAL_PROOF_PREFIX,
  OWNER_PASSWORD_PATH,
  type PairResponse,
} from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { bootServer, type TestServer } from './helpers.js';

const OWNER = 'restart-proxy-owner-token-0123456789abcdef';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };

const dirs: string[] = [];

function tempDir(): string {
  const dir = makeTestTempDir('cairn-restart-proxy-');
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function call(
  s: TestServer,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; peer?: string } = {},
): Promise<Response> {
  const openPair =
    method === 'POST' && (path === '/api/remote/pair' || path === OWNER_PASSWORD_PATH);
  return Promise.resolve(
    s.app.request(
      path,
      {
        method,
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(openPair ? { [BROWSER_AUTH_HEADER]: '1' } : {}),
          ...options.headers,
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      },
      options.peer === undefined
        ? undefined
        : { incoming: { socket: { remoteAddress: options.peer } } },
    ),
  );
}

function authCookieOf(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const pair = header.split(';')[0] ?? '';
  expect(pair.startsWith('cairn_auth=')).toBe(true);
  return pair;
}

const PASSWORD = 'correct horse battery';

describe('session persistence across server restart', () => {
  test('paired device cookie and bearer token survive full server restart against same SQLite DB', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'server.db');

    const firstHandle = openDbWithHandle(dbPath);
    const first = bootServer({ db: firstHandle.db, authToken: OWNER });
    const grantRes = await call(first, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
    expect(grantRes.status).toBe(201);
    const { code } = (await grantRes.json()) as { code: string };

    const pairRes = await call(first, 'POST', '/api/remote/pair', {
      body: { code, name: 'macOS' },
      peer: '100.64.0.21',
    });
    expect(pairRes.status).toBe(201);
    const cookie = authCookieOf(pairRes);
    const paired = (await pairRes.json()) as PairResponse;
    expect(paired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);

    first.dispose();
    firstHandle.close();

    const secondHandle = openDbWithHandle(dbPath);
    const second = bootServer({ db: secondHandle.db, authToken: OWNER });
    try {
      const sessionRes = await call(second, 'GET', '/api/auth/session', {
        headers: { [BROWSER_AUTH_HEADER]: '1', cookie },
      });
      expect(sessionRes.status).toBe(204);

      const teamsRes = await call(second, 'GET', '/api/teams', {
        headers: { cookie },
      });
      expect(teamsRes.status).toBe(200);

      const ticketRes = await call(second, 'POST', '/api/auth/stream-ticket', {
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
      });
      expect(ticketRes.status).toBe(200);

      const bearerRes = await call(second, 'GET', '/api/teams', {
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(bearerRes.status).toBe(200);
    } finally {
      second.dispose();
      secondHandle.close();
    }
  });
});

describe('reverse proxy origin', () => {
  test('a loopback reverse proxy rewriting Host with X-Forwarded-Host signs in with a Secure cookie', async () => {
    const s = bootServer({ authToken: OWNER });
    writeOwnerPassword(s.ctx.homeDir, PASSWORD);
    const proxyHeaders = {
      host: '127.0.0.1:8787',
      'x-forwarded-host': 'app.instabox.example',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.42',
      origin: 'https://app.instabox.example',
      'sec-fetch-site': 'same-origin',
    };

    const signIn = await call(s, 'POST', OWNER_PASSWORD_PATH, {
      headers: proxyHeaders,
      body: { password: PASSWORD },
      peer: '127.0.0.1',
    });
    expect(signIn.status).toBe(204);
    expect(signIn.headers.get('set-cookie')).toContain('; Secure');
    const cookie = authCookieOf(signIn);

    const sessionRes = await call(s, 'GET', '/api/auth/session', {
      headers: { ...proxyHeaders, [BROWSER_AUTH_HEADER]: '1', cookie },
      peer: '127.0.0.1',
    });
    expect(sessionRes.status).toBe(204);
  });

  test('forwarded host is accepted from a configured trusted proxy and rejected from an untrusted peer', async () => {
    const trustedProxy = '172.17.0.1';
    const untrustedPeer = '203.0.113.9';
    const s = bootServer({
      authToken: OWNER,
      trustedProxies: new Set([trustedProxy]),
    });
    writeOwnerPassword(s.ctx.homeDir, PASSWORD);

    const allowed = await call(s, 'POST', OWNER_PASSWORD_PATH, {
      headers: {
        host: '127.0.0.1:8787',
        'x-forwarded-host': 'box.example.com',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '198.51.100.7',
        origin: 'https://box.example.com',
        'sec-fetch-site': 'same-origin',
      },
      body: { password: PASSWORD },
      peer: trustedProxy,
    });
    expect(allowed.status).toBe(204);

    const spoofed = await call(s, 'POST', OWNER_PASSWORD_PATH, {
      headers: {
        host: '127.0.0.1:8787',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '10.0.0.1',
        origin: 'https://evil.example',
        'sec-fetch-site': 'same-origin',
      },
      body: { password: PASSWORD },
      peer: untrustedPeer,
    });
    expect(spoofed.status).toBe(403);
  });

  test('ignores a spoofed X-Forwarded-Host when Host is not loopback', async () => {
    const s = bootServer({ authToken: OWNER });
    writeOwnerPassword(s.ctx.homeDir, PASSWORD);

    const nonLoopbackHostOverride = await call(s, 'POST', OWNER_PASSWORD_PATH, {
      headers: {
        host: 'real.example.com',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.10',
        origin: 'https://evil.example',
        'sec-fetch-site': 'same-origin',
      },
      body: { password: PASSWORD },
      peer: '127.0.0.1',
    });
    expect(nonLoopbackHostOverride.status).toBe(403);
  });

  test('local-proof endpoint proves owner token possession via HMAC and refuses proxied callers', async () => {
    const s = bootServer({ authToken: OWNER });
    const nonce = 'a'.repeat(48);
    const direct = await call(s, 'POST', LOCAL_PROOF_PATH, {
      body: { nonce },
      peer: '127.0.0.1',
    });
    expect(direct.status).toBe(200);
    const { proof } = (await direct.json()) as { proof: string };
    const expected = createHmac('sha256', OWNER)
      .update(`${LOCAL_PROOF_PREFIX}0f9d3a52-6c1e-4b7a-9d3e-5a1c2b4d6e80:${nonce}`)
      .digest('hex');
    expect(proof).toBe(expected);

    const proxied = await call(s, 'POST', LOCAL_PROOF_PATH, {
      headers: { 'x-forwarded-for': '203.0.113.9' },
      body: { nonce },
      peer: '127.0.0.1',
    });
    expect(proxied.status).toBe(403);
  });
});
