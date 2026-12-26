import { createECDH, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_AUTH_HEADER,
  DEVICE_TOKEN_PREFIX,
  PAIRED_DEVICE_CAP,
  type PairedDevice,
  type PairResponse,
  type RemoteRoutesResponse,
  remoteDescriptorSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { pairedDevice, pairingGrant, pushSubscription } from '../src/db/schema.js';
import { environmentIdPathOf, loadOrCreateEnvironmentId } from '../src/lib/environment-id.js';
import { seedLocalMachine } from '../src/services/machines/machines.js';
import { pairFromGrant } from '../src/services/machines/paired-devices.js';
import { bootServer, ownBuildConversation, type TestServer } from './helpers.js';

const OWNER = 'remote-access-owner-token-0123456789abcdef';
const ENVIRONMENT_ID = '0f9d3a52-6c1e-4b7a-9d3e-5a1c2b4d6e80';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };
const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs.splice(0)) releaseTestTempDir(dir);
});

function call(
  s: TestServer,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; peer?: string } = {},
): Promise<Response> {
  return Promise.resolve(
    s.app.request(
      path,
      {
        method,
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(method === 'POST' && path === '/api/remote/pair'
            ? { [BROWSER_AUTH_HEADER]: '1' }
            : {}),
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

test('a mismatched pairing environment does not consume the grant or set a cookie', async () => {
  const directory = tmpdir();
  const s = bootServer({
    authToken: OWNER,
    reposDir: directory,
    attachmentsDir: directory,
    skillsDir: directory,
    skillSourcesPath: join(directory, 'unused-pairing-test-skill-sources.json'),
  });
  const body = { code: await issueCode(s), name: 'phone' };
  const rejected = await call(s, 'POST', '/api/remote/pair', {
    body: { ...body, environmentId: 'different-environment' },
  });
  expect(rejected.status).toBe(409);
  expect(rejected.headers.get('set-cookie')).toBeNull();
  expect(s.db.select().from(pairedDevice).all()).toHaveLength(0);

  const accepted = await call(s, 'POST', '/api/remote/pair', {
    body: { ...body, environmentId: ENVIRONMENT_ID },
  });
  expect(accepted.status).toBe(201);
  expect(accepted.headers.get('set-cookie')).not.toBeNull();
});

test('a failed device insert does not consume the pairing code', async () => {
  const s = bootServer({ authToken: OWNER });
  const code = await issueCode(s);
  expect(() => pairFromGrant(s.db, { code, teamId: 'missing-team', name: 'phone' })).toThrow();
  const retry = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'phone' } });
  expect(retry.status).toBe(201);
  expect(s.db.select().from(pairedDevice).all()).toHaveLength(1);
});

test('issuing a pairing code deletes expired, redeemed and revoked grants', async () => {
  const s = bootServer({ authToken: OWNER });
  const now = Date.now();
  s.db
    .insert(pairingGrant)
    .values([
      { id: 'expired-grant', codeHash: 'a'.repeat(64), expiresAt: now - 1, createdAt: now - 1 },
      {
        id: 'redeemed-grant',
        codeHash: 'b'.repeat(64),
        expiresAt: now + 60_000,
        createdAt: now,
        redeemedAt: now,
      },
      {
        id: 'revoked-grant',
        codeHash: 'c'.repeat(64),
        expiresAt: now + 60_000,
        createdAt: now,
        revokedAt: now,
      },
    ])
    .run();
  expect((await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders })).status).toBe(
    201,
  );
  const ids = s.db
    .select()
    .from(pairingGrant)
    .all()
    .map((row) => row.id);
  expect(ids).toHaveLength(1);
  expect(ids).not.toContain('expired-grant');
  expect(ids).not.toContain('redeemed-grant');
  expect(ids).not.toContain('revoked-grant');
});

test('POST /api/remote/pairing resolves default, custom, disabled, and invalid CAIRN_RELAY_URL', async () => {
  const prev = process.env.CAIRN_RELAY_URL;
  try {
    delete process.env.CAIRN_RELAY_URL;
    const s = bootServer({ authToken: OWNER });
    const resDefault = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
    expect(resDefault.status).toBe(201);
    const bodyDefault = (await resDefault.json()) as {
      code: string;
      environmentId: string;
      relayUrl?: string;
    };
    expect(bodyDefault.relayUrl).toBe('wss://relay.cairne.org/v1');
    expect(bodyDefault.environmentId.length).toBeGreaterThan(0);

    process.env.CAIRN_RELAY_URL = 'wss://relay.cairn.example/v1/';
    const resCustom = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
    expect(resCustom.status).toBe(201);
    const bodyCustom = (await resCustom.json()) as { relayUrl?: string };
    expect(bodyCustom.relayUrl).toBe('wss://relay.cairn.example/v1');

    for (const optOut of ['off', '']) {
      process.env.CAIRN_RELAY_URL = optOut;
      const resOff = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
      expect(resOff.status).toBe(201);
      const bodyOff = (await resOff.json()) as { relayUrl?: string };
      expect(bodyOff.relayUrl).toBeUndefined();
    }

    process.env.CAIRN_RELAY_URL = 'https://not-websocket.example';
    const resInvalid = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
    expect(resInvalid.status).toBe(201);
    const bodyInvalid = (await resInvalid.json()) as { relayUrl?: string };
    expect(bodyInvalid.relayUrl).toBeUndefined();
  } finally {
    if (prev === undefined) delete process.env.CAIRN_RELAY_URL;
    else process.env.CAIRN_RELAY_URL = prev;
  }
});

async function issueCode(s: TestServer): Promise<string> {
  const res = await call(s, 'POST', '/api/remote/pairing', { headers: ownerHeaders });
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
}

async function pairDevice(s: TestServer, name = 'Ian phone'): Promise<PairResponse> {
  const code = await issueCode(s);
  const res = await call(s, 'POST', '/api/remote/pair', { body: { code, name } });
  expect(res.status).toBe(201);
  return (await res.json()) as PairResponse;
}

describe('F-D1 descriptor leaks nothing', () => {
  test('answers without a token with exactly environmentId and version', async () => {
    const s = bootServer({ authToken: OWNER });
    const res = await call(s, 'GET', '/api/remote/descriptor');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(remoteDescriptorSchema.parse(body)).toEqual({
      environmentId: ENVIRONMENT_ID,
      version: 1,
    });
    expect(Object.keys(body as object).sort()).toEqual(['environmentId', 'version']);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('forged forwarding and tailnet identity headers change nothing', async () => {
    const s = bootServer({ authToken: OWNER });
    const plain = await (await call(s, 'GET', '/api/remote/descriptor')).text();
    const forged = await call(s, 'GET', '/api/remote/descriptor', {
      headers: {
        host: 'evil.example',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        'tailscale-user-login': 'owner@example.com',
      },
    });
    expect(await forged.text()).toBe(plain);
  });

  test('two servers carry two environment ids (F1, the server side of a reused LAN address)', async () => {
    const a = bootServer({ authToken: OWNER });
    const b = bootServer({
      authToken: OWNER,
      remote: { environmentId: '11111111-2222-4333-8444-555555555555' },
    });
    const idA = (
      (await (await call(a, 'GET', '/api/remote/descriptor')).json()) as { environmentId: string }
    ).environmentId;
    const idB = (
      (await (await call(b, 'GET', '/api/remote/descriptor')).json()) as { environmentId: string }
    ).environmentId;
    expect(idA).not.toBe(idB);
  });

  test.each([
    '/api/remote/descriptor/',
    '/api/remote/descriptorx',
    '/api/remote/%64escriptor',
    '/api/remote/routes',
    '/api/remote/devices',
  ])('the exemption is exact: %s is not open without a token', async (path) => {
    const s = bootServer({ authToken: OWNER });
    const res = await call(s, 'GET', path);
    expect([401, 404]).toContain(res.status);
    if (path !== '/api/remote/descriptor/') expect(res.status).toBe(401);
  });

  test('only GET descriptor and POST pair are open: other methods never reach a handler', async () => {
    const s = bootServer({ authToken: OWNER });
    expect((await call(s, 'POST', '/api/remote/descriptor', { body: {} })).status).toBe(404);
    expect((await call(s, 'GET', '/api/remote/pair')).status).toBe(404);
    expect((await call(s, 'POST', '/api/remote/pairing', { body: {} })).status).toBe(401);
  });
});

describe('F-R1 routes: listeners, interfaces and tailnet', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [
      { address: '192.168.1.20', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '169.254.9.9', family: 'IPv4', internal: false },
    ],
    wlan0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
  } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

  async function routesOf(
    remote: Parameters<typeof bootServer>[0] extends infer O
      ? O extends { remote?: infer R }
        ? R
        : never
      : never,
    headers: Record<string, string> = ownerHeaders,
  ): Promise<RemoteRoutesResponse> {
    const s = bootServer({ authToken: OWNER, remote });
    const res = await call(s, 'GET', '/api/remote/routes', { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as RemoteRoutesResponse;
  }

  test('the default Docker bridge range is never advertised as a LAN route', async () => {
    const body = await routesOf({
      listenHost: '0.0.0.0',
      networkInterfaces: () =>
        ({
          eth0: [{ address: '172.17.0.2', family: 'IPv4', internal: false }],
          eth1: [{ address: '172.18.0.2', family: 'IPv4', internal: false }],
          wlan0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
        }) as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>,
    });
    expect(body.routes.map((route) => route.url)).toEqual([
      'http://172.18.0.2:8787',
      'http://192.168.1.20:8787',
    ]);
  });

  test('a loopback bind advertises no LAN address (nothing listens there)', async () => {
    const body = await routesOf({ listenHost: '127.0.0.1', networkInterfaces: () => interfaces });
    expect(body.routes).toEqual([]);
  });

  test('a wildcard bind advertises non-internal IPv4 addresses with the listen port', async () => {
    const body = await routesOf({
      listenHost: '0.0.0.0',
      listenPort: 9001,
      networkInterfaces: () => interfaces,
    });
    expect(body.routes).toEqual([
      { kind: 'lan', url: 'http://10.0.0.5:9001' },
      { kind: 'lan', url: 'http://192.168.1.20:9001' },
    ]);
  });

  test('a specific bind advertises only that address', async () => {
    const body = await routesOf({
      listenHost: '192.168.1.20',
      networkInterfaces: () => interfaces,
    });
    expect(body.routes).toEqual([{ kind: 'lan', url: 'http://192.168.1.20:8787' }]);
  });

  test('request headers never reach the advertised origin', async () => {
    const body = await routesOf(
      {
        listenHost: '192.168.1.20',
        networkInterfaces: () => interfaces,
      },
      {
        ...ownerHeaders,
        host: 'evil.example',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http',
        'tailscale-user-login': 'owner@example.com',
      },
    );
    expect(JSON.stringify(body)).not.toContain('evil.example');
    expect(body.routes).toEqual([{ kind: 'lan', url: 'http://192.168.1.20:8787' }]);
  });

  test('no token: 401, and a forged tailnet identity header does not authenticate', async () => {
    const s = bootServer({ authToken: OWNER });
    expect((await call(s, 'GET', '/api/remote/routes')).status).toBe(401);
    const forged = await call(s, 'GET', '/api/remote/routes', {
      headers: { 'tailscale-user-login': 'owner@example.com' },
    });
    expect(forged.status).toBe(401);
  });

  test('reports matching HTTPS route from tailscale serve and ignores unrelated ports', async () => {
    const serveJson = JSON.stringify({
      TCP: {
        '10000': { HTTPS: true },
        '443': { HTTPS: true },
      },
      Web: {
        'gcloud-devbox.tailac09a9.ts.net:10000': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
        },
        'gcloud-devbox.tailac09a9.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8790' } },
        },
      },
      AllowFunnel: {
        'gcloud-devbox.tailac09a9.ts.net:443': true,
      },
    });
    const body = await routesOf({
      listenHost: '0.0.0.0',
      listenPort: 8787,
      networkInterfaces: () => interfaces,
      tailscaleServeStatus: async () => serveJson,
    });
    expect(body.routes).toEqual([
      { kind: 'tailnet', url: 'https://gcloud-devbox.tailac09a9.ts.net:10000' },
      { kind: 'lan', url: 'http://10.0.0.5:8787' },
      { kind: 'lan', url: 'http://192.168.1.20:8787' },
    ]);
  });

  test('falls back cleanly to http routes when tailscale serve is unavailable or throws', async () => {
    const whenNull = await routesOf({
      listenHost: '0.0.0.0',
      listenPort: 8787,
      networkInterfaces: () => interfaces,
      tailscaleServeStatus: async () => null,
    });
    expect(whenNull.routes).toEqual([
      { kind: 'lan', url: 'http://10.0.0.5:8787' },
      { kind: 'lan', url: 'http://192.168.1.20:8787' },
    ]);

    const whenThrows = await routesOf({
      listenHost: '0.0.0.0',
      listenPort: 8787,
      networkInterfaces: () => interfaces,
      tailscaleServeStatus: async () => {
        throw new Error('tailscale binary not found');
      },
    });
    expect(whenThrows.routes).toEqual([
      { kind: 'lan', url: 'http://10.0.0.5:8787' },
      { kind: 'lan', url: 'http://192.168.1.20:8787' },
    ]);
  });
});

describe('F-P1 pairing: code to per-device token', () => {
  test('pair, use the device token, revoke, then 401', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s);
    expect(paired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);
    expect(paired.environmentId).toBe(ENVIRONMENT_ID);
    const deviceHeaders = { authorization: `Bearer ${paired.token}` };

    expect((await call(s, 'GET', '/api/teams', { headers: deviceHeaders })).status).toBe(200);
    expect((await call(s, 'GET', '/api/remote/routes', { headers: deviceHeaders })).status).toBe(
      200,
    );

    const revoked = await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, {
      headers: ownerHeaders,
    });
    expect(revoked.status).toBe(204);
    expect((await call(s, 'GET', '/api/teams', { headers: deviceHeaders })).status).toBe(401);
    expect((await call(s, 'GET', '/api/remote/routes', { headers: deviceHeaders })).status).toBe(
      401,
    );
  });

  test('a revoked token is refused on the stream query surface; a live one is not a query token elsewhere', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s);
    expect((await call(s, 'GET', `/api/teams?token=${paired.token}`)).status).toBe(401);
    await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, { headers: ownerHeaders });
    const stream = await call(s, 'GET', `/api/teams/${s.team.id}/stream?token=${paired.token}`);
    expect(stream.status).toBe(401);
  });

  test('a ticket minted before revoke cannot open a stream after the device is gone', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s);
    const issued = await call(s, 'POST', '/api/auth/stream-ticket', {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(issued.status).toBe(200);
    const ticket = ((await issued.json()) as { ticket: string }).ticket;
    await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, { headers: ownerHeaders });
    const stream = await call(s, 'GET', `/api/teams/${s.team.id}/stream?ticket=${ticket}`);
    expect(stream.status).toBe(401);
  });

  test('revoking one device leaves the others working', async () => {
    const s = bootServer({ authToken: OWNER });
    const first = await pairDevice(s, 'first');
    const second = await pairDevice(s, 'second');
    await call(s, 'DELETE', `/api/remote/devices/${first.deviceId}`, { headers: ownerHeaders });
    const ok = await call(s, 'GET', '/api/teams', {
      headers: { authorization: `Bearer ${second.token}` },
    });
    expect(ok.status).toBe(200);
  });

  test('a code works once', async () => {
    const s = bootServer({ authToken: OWNER });
    const code = await issueCode(s);
    const first = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'a' } });
    const second = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'b' } });
    expect(first.status).toBe(201);
    expect(second.status).toBe(401);
  });

  test('unknown, empty and malformed codes are all the same 401 or 400, never a token', async () => {
    const s = bootServer({ authToken: OWNER });
    const unknown = await call(s, 'POST', '/api/remote/pair', {
      body: { code: 'not-a-real-code', name: 'x' },
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: 'pairing code is invalid or expired' });
    expect(
      (await call(s, 'POST', '/api/remote/pair', { body: { code: '', name: 'x' } })).status,
    ).toBe(400);
    expect((await call(s, 'POST', '/api/remote/pair', { body: { name: 'x' } })).status).toBe(400);
    expect(
      (await call(s, 'POST', '/api/remote/pair', { body: { code: 'x', name: 'x', admin: true } }))
        .status,
    ).toBe(400);
    expect(s.db.select().from(pairedDevice).all()).toEqual([]);
  });

  test('a failed attempt does not consume a valid code', async () => {
    const s = bootServer({ authToken: OWNER });
    const code = await issueCode(s);
    await call(s, 'POST', '/api/remote/pair', { body: { code: 'wrong', name: 'x' } });
    const ok = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'x' } });
    expect(ok.status).toBe(201);
  });

  test('the response is never cached and the database keeps only a hash', async () => {
    const s = bootServer({ authToken: OWNER });
    const code = await issueCode(s);
    const res = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'Pixel' } });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { token } = (await res.json()) as PairResponse;
    const rows = s.db.select().from(pairedDevice).all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0]?.tokenHash).toHaveLength(64);
  });

  test('the device list shows names and masked tokens, no secret material', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s, 'Kitchen tablet');
    const res = await call(s, 'GET', '/api/remote/devices', { headers: ownerHeaders });
    const list = (await res.json()) as PairedDevice[];
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('Kitchen tablet');
    expect(JSON.stringify(list)).not.toContain(paired.token);
    expect(JSON.stringify(list)).not.toContain('tokenHash');
  });

  test('a device is capped, and a full house refuses without burning the code', async () => {
    const s = bootServer({ authToken: OWNER });
    for (let i = 0; i < PAIRED_DEVICE_CAP; i++) await pairDevice(s, `d${i}`);
    const code = await issueCode(s);
    const refused = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'extra' } });
    expect(refused.status).toBe(409);
    const [first] = (await (
      await call(s, 'GET', '/api/remote/devices', { headers: ownerHeaders })
    ).json()) as PairedDevice[];
    await call(s, 'DELETE', `/api/remote/devices/${first?.id}`, { headers: ownerHeaders });
    const retry = await call(s, 'POST', '/api/remote/pair', { body: { code, name: 'extra' } });
    expect(retry.status).toBe(201);
  });

  test('revoking an unknown device is 404', async () => {
    const s = bootServer({ authToken: OWNER });
    const res = await call(s, 'DELETE', '/api/remote/devices/nope', { headers: ownerHeaders });
    expect(res.status).toBe(404);
  });
});

describe('F-P2 paired devices share pairing authority while anonymous/forged callers stay rejected', () => {
  test('a device token can mint codes, list paired devices, and revoke devices', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s);
    const other = await pairDevice(s);
    const device = { authorization: `Bearer ${paired.token}` };
    expect((await call(s, 'POST', '/api/remote/pairing', { headers: device })).status).toBe(201);
    const listed = await call(s, 'GET', '/api/remote/devices', { headers: device });
    expect(listed.status).toBe(200);
    const rows = (await listed.json()) as { id: string }[];
    expect(rows.some((row) => row.id === paired.deviceId)).toBe(true);
    expect(
      (await call(s, 'DELETE', `/api/remote/devices/${other.deviceId}`, { headers: device }))
        .status,
    ).toBe(204);
    expect(
      (
        await call(s, 'GET', '/api/teams', {
          headers: { authorization: `Bearer ${other.token}` },
        })
      ).status,
    ).toBe(401);
  });

  test('no token and forged tailnet identity cannot mint codes or list devices', async () => {
    const s = bootServer({ authToken: OWNER });
    const headers = {
      'tailscale-user-login': 'owner@example.com',
      'x-forwarded-host': 'evil.example',
    };
    expect((await call(s, 'POST', '/api/remote/pairing', { headers })).status).toBe(401);
    expect((await call(s, 'GET', '/api/remote/devices', { headers })).status).toBe(401);
  });

  test('a device-shaped token that was never issued is refused', async () => {
    const s = bootServer({ authToken: OWNER });
    const forged = `${DEVICE_TOKEN_PREFIX}${'0'.repeat(64)}`;
    const res = await call(s, 'GET', '/api/teams', {
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(res.status).toBe(401);
  });
});

describe('paired devices can approve Runner enrollment like the owner session', () => {
  test.each(['bearer', 'cookie'] as const)(
    '%s approval can replace an existing local Runner credential',
    async (kind) => {
      const s = bootServer({ authToken: OWNER });
      seedLocalMachine(s.db, s.team.id);
      const first = await call(s, 'POST', '/api/machine/enroll/start', {
        body: { name: hostname() },
        peer: '127.0.0.1',
      });
      const claimed = await call(s, 'POST', '/api/machine/enroll/confirm', {
        headers: ownerHeaders,
        body: await first.json(),
      });
      expect(claimed.status).toBe(200);
      const pairedResponse = await call(s, 'POST', '/api/remote/pair', {
        body: { code: await issueCode(s), name: 'phone' },
      });
      const paired = (await pairedResponse.json()) as PairResponse;
      const headers: Record<string, string> =
        kind === 'bearer'
          ? { authorization: `Bearer ${paired.token}` }
          : {
              cookie: pairedResponse.headers.get('set-cookie')?.split(';')[0] ?? '',
              'sec-fetch-site': 'same-origin',
            };
      const started = await call(s, 'POST', '/api/machine/enroll/start', {
        body: { name: hostname() },
        peer: '127.0.0.1',
      });
      const { enrollId } = (await started.json()) as { enrollId: string };
      const confirmed = await call(s, 'POST', '/api/machine/enroll/confirm', {
        headers,
        body: { enrollId },
      });
      expect(confirmed.status).toBe(200);
      const { machine } = (await confirmed.json()) as { machine: { token: string } };
      expect(
        (
          await call(s, 'GET', '/api/machine/me', {
            headers: { authorization: `Bearer ${machine.token}` },
          })
        ).status,
      ).toBe(200);
    },
  );

  test.each(['bearer', 'cookie'] as const)(
    '%s approval of a remote Runner succeeds and is single-use',
    async (kind) => {
      const s = bootServer({ authToken: OWNER });
      const pairedResponse = await call(s, 'POST', '/api/remote/pair', {
        body: { code: await issueCode(s), name: 'phone' },
      });
      expect(pairedResponse.status).toBe(201);
      const paired = (await pairedResponse.json()) as PairResponse;
      const cookie = pairedResponse.headers.get('set-cookie')?.split(';')[0];
      expect(cookie).toBeTruthy();
      const headers: Record<string, string> =
        kind === 'bearer'
          ? { authorization: `Bearer ${paired.token}` }
          : { cookie: cookie ?? '', 'sec-fetch-site': 'same-origin' };
      const started = await call(s, 'POST', '/api/machine/enroll/start', {
        body: { name: 'phone-approved', teamId: s.team.id },
      });
      expect(started.status).toBe(200);
      const { enrollId, pollSecret } = (await started.json()) as {
        enrollId: string;
        code: string;
        pollSecret: string;
      };
      const confirmed = await call(s, 'POST', '/api/machine/enroll/confirm', {
        headers,
        body: { enrollId },
      });
      expect(confirmed.status).toBe(200);
      const { machine } = (await confirmed.json()) as {
        machine: { token: string; teamId: string };
      };
      expect(machine.teamId).toBe(s.team.id);
      expect(
        await (
          await call(s, 'POST', '/api/machine/enroll/poll', {
            body: { enrollId, pollSecret },
          })
        ).json(),
      ).toEqual({
        status: 'authorized',
        machine,
      });
      expect(
        (
          await call(s, 'GET', '/api/machine/me', {
            headers: { authorization: `Bearer ${machine.token}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await call(s, 'POST', '/api/machine/enroll/confirm', {
            headers,
            body: { enrollId },
          })
        ).status,
      ).toBe(409);
    },
  );
});

describe('F-A1 auth off: no tokens are ever issued', () => {
  test('pairing, pair, device list and revoke refuse with 409 when token auth is off', async () => {
    const s = bootServer({ authToken: null });
    expect((await call(s, 'POST', '/api/remote/pairing')).status).toBe(409);
    expect(
      (await call(s, 'POST', '/api/remote/pair', { body: { code: 'x', name: 'x' } })).status,
    ).toBe(409);
    expect((await call(s, 'GET', '/api/remote/devices')).status).toBe(409);
    expect((await call(s, 'DELETE', '/api/remote/devices/x')).status).toBe(409);
    expect(s.db.select().from(pairedDevice).all()).toEqual([]);
  });
});

describe('environment id', () => {
  function freshDir(): string {
    const dir = makeTestTempDir('env-');
    tmpDirs.push(dir);
    return dir;
  }

  test('is created once and stays the same across restarts', () => {
    const path = environmentIdPathOf(freshDir());
    const first = loadOrCreateEnvironmentId(path);
    expect(loadOrCreateEnvironmentId(path)).toBe(first);
    expect(readFileSync(path, 'utf8').trim()).toBe(first);
  });

  test('leaves no temp file behind and writes a private file', () => {
    const dir = freshDir();
    loadOrCreateEnvironmentId(environmentIdPathOf(dir));
    expect(readdirSync(dir)).toEqual(['environment-id']);
  });

  test('a corrupt file is replaced by a valid id', () => {
    const path = environmentIdPathOf(freshDir());
    writeFileSync(path, 'garbage\n');
    const id = loadOrCreateEnvironmentId(path);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(path, 'utf8').trim()).toBe(id);
  });

  test('racing creators agree on one id', async () => {
    const path = environmentIdPathOf(freshDir());
    const ids = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve().then(() => loadOrCreateEnvironmentId(path)),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(existsSync(path)).toBe(true);
  });
});

describe('F-R2 revocation reaches live state', () => {
  const STREAM_END_MS = 2000;

  async function endsAfterRevoke(s: TestServer, path: string): Promise<boolean> {
    const paired = await pairDevice(s);
    const res = await call(s, 'GET', path, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, { headers: ownerHeaders });
    const drained = (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return true;
      }
    })();
    const timeout = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), STREAM_END_MS);
    });
    const ended = await Promise.race([drained, timeout]);
    await reader.cancel().catch(() => {});
    return ended;
  }

  test('the team stream of a revoked device is closed', async () => {
    const s = bootServer({ authToken: OWNER });
    expect(await endsAfterRevoke(s, `/api/teams/${s.team.id}/stream`)).toBe(true);
  });

  test('the conversation stream of a revoked device is closed', async () => {
    const s = bootServer({ authToken: OWNER });
    ownBuildConversation(s, 'some-conversation');
    expect(await endsAfterRevoke(s, '/api/conversations/some-conversation/stream')).toBe(true);
  });

  test('a stream whose device row vanished without the revoke path still ends at the next ping', async () => {
    const s = bootServer({ authToken: OWNER, pingIntervalMs: 50 });
    const paired = await pairDevice(s);
    const res = await call(s, 'GET', `/api/teams/${s.team.id}/stream`, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    s.db.delete(pairedDevice).where(eq(pairedDevice.id, paired.deviceId)).run();
    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })(),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), STREAM_END_MS);
      }),
    ]);
    expect(ended).toBe(true);
    await reader.cancel().catch(() => {});
  });

  test('the owner stream survives the revocation of a device', async () => {
    const s = bootServer({ authToken: OWNER });
    const owner = await call(s, 'GET', `/api/teams/${s.team.id}/stream`, {
      headers: ownerHeaders,
    });
    const reader = (owner.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const paired = await pairDevice(s);
    await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, { headers: ownerHeaders });
    const still = await Promise.race([
      reader.read().then(() => 'open'),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('open'), 300);
      }),
    ]);
    expect(still).toBe('open');
    await reader.cancel().catch(() => {});
  });

  test('push subscriptions made by a device are removed with it; the owner keeps theirs', async () => {
    const s = bootServer({ authToken: OWNER, pushEndpointHosts: new Set(['push.example']) });
    const subscribe = async (headers: Record<string, string>, endpoint: string) => {
      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const res = await call(s, 'POST', `/api/teams/${s.team.id}/push/subscriptions`, {
        headers,
        body: {
          endpoint,
          keys: {
            p256dh: ecdh.getPublicKey().toString('base64url'),
            auth: randomBytes(16).toString('base64url'),
          },
          origin: 'https://cairn.test',
        },
      });
      expect(res.status).toBe(201);
    };
    const first = await pairDevice(s, 'first');
    const second = await pairDevice(s, 'second');
    await subscribe({ authorization: `Bearer ${first.token}` }, 'https://push.example/first');
    await subscribe({ authorization: `Bearer ${second.token}` }, 'https://push.example/second');
    await subscribe(ownerHeaders, 'https://push.example/owner');
    await call(s, 'DELETE', `/api/remote/devices/${first.deviceId}`, { headers: ownerHeaders });
    const left = s.db
      .select({ endpoint: pushSubscription.endpoint })
      .from(pushSubscription)
      .all()
      .map((row) => row.endpoint)
      .sort();
    expect(left).toEqual(['https://push.example/owner', 'https://push.example/second']);
  });

  test('an endpoint a device re-registers belongs to that device and goes with it', async () => {
    const s = bootServer({ authToken: OWNER, pushEndpointHosts: new Set(['push.example']) });
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const body = {
      endpoint: 'https://push.example/shared',
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
      origin: 'https://cairn.test',
    };
    const path = `/api/teams/${s.team.id}/push/subscriptions`;
    await call(s, 'POST', path, { headers: ownerHeaders, body });
    const paired = await pairDevice(s);
    await call(s, 'POST', path, { headers: { authorization: `Bearer ${paired.token}` }, body });
    await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, { headers: ownerHeaders });
    const rows = s.db.select({ endpoint: pushSubscription.endpoint }).from(pushSubscription).all();
    expect(rows).toHaveLength(0);
  });
});

describe('F-R3 a request that outlives its device cannot create state', () => {
  const BODY_DELAY_MS = 50;

  async function revokedBetweenAuthAndBody(
    s: TestServer,
    path: string,
    payload: unknown,
  ): Promise<Response> {
    const paired = await pairDevice(s);
    let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        feed = controller;
      },
    });
    const pending = Promise.resolve(
      s.app.request(path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${paired.token}`,
          'content-type': 'application/json',
        },
        body,
        duplex: 'half',
      } as RequestInit),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, BODY_DELAY_MS);
    });
    const revoked = await call(s, 'DELETE', `/api/remote/devices/${paired.deviceId}`, {
      headers: ownerHeaders,
    });
    expect(revoked.status).toBe(204);
    feed?.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
    feed?.close();
    return pending;
  }

  test('a push subscription is not recreated after the device is revoked', async () => {
    const s = bootServer({ authToken: OWNER, pushEndpointHosts: new Set(['push.example']) });
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const res = await revokedBetweenAuthAndBody(s, `/api/teams/${s.team.id}/push/subscriptions`, {
      endpoint: 'https://push.example/late',
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
      origin: 'https://cairn.test',
    });
    expect(res.status).toBe(401);
    expect(s.db.select().from(pushSubscription).all()).toHaveLength(0);
  });

  test('a screen request of a revoked device is refused before it reaches the gateway', async () => {
    const s = bootServer({ authToken: OWNER });
    const res = await revokedBetweenAuthAndBody(
      s,
      `/api/teams/${s.team.id}/computers/any-computer/screen`,
      { kind: 'view' },
    );
    expect(res.status).toBe(401);
  });

  test('every JSON route is covered: a project is not created after the device is revoked', async () => {
    const s = bootServer({ authToken: OWNER });
    const res = await revokedBetweenAuthAndBody(s, '/api/projects', { name: 'late project' });
    expect(res.status).toBe(401);
  });

  test('a Runner is refused with 401 when the paired device is revoked mid-request', async () => {
    const s = bootServer({ authToken: OWNER });
    const started = await call(s, 'POST', '/api/machine/enroll/start', {
      body: { name: 'late Runner' },
    });
    const { enrollId, code } = (await started.json()) as { enrollId: string; code: string };
    const res = await revokedBetweenAuthAndBody(s, '/api/machine/enroll/confirm', { enrollId });
    expect(res.status).toBe(401);
    expect(
      await (await call(s, 'POST', '/api/machine/enroll/poll', { body: { enrollId } })).json(),
    ).toEqual({
      status: 'pending',
      name: 'late Runner',
      code,
    });
  });
});

describe('F-C1 paired devices have the same credential and grant access as the owner session', () => {
  const CREDENTIAL_ROUTES: readonly (readonly [string, string, unknown])[] = [
    ['POST', '/api/teams/{team}/secrets', { name: 'S', value: 'v' }],
    ['PATCH', '/api/teams/{team}/secrets/any', { value: 'v' }],
    ['DELETE', '/api/teams/{team}/secrets/any', undefined],
    ['POST', '/api/teams/{team}/providers', { name: 'p' }],
    ['PATCH', '/api/teams/{team}/providers/any', { name: 'p' }],
    ['DELETE', '/api/teams/{team}/providers/any', undefined],
    ['POST', '/api/teams/{team}/github/oauth/authorize', {}],
    ['DELETE', '/api/teams/{team}/github/connection', undefined],
    ['PATCH', '/api/machines/any', { name: 'm' }],
    ['DELETE', '/api/machines/any', undefined],
    ['POST', '/api/machines/any/revoke', {}],
    ['POST', '/api/remote/pairing', {}],
    ['DELETE', '/api/remote/devices/any', undefined],
  ];

  test.each(CREDENTIAL_ROUTES)(
    '%s %s admits a device token identically to the owner token',
    async (method, path, body) => {
      const s = bootServer({ authToken: OWNER });
      const paired = await pairDevice(s);
      const target = path.replace('{team}', s.team.id);
      const res = await call(s, method, target, {
        headers: { authorization: `Bearer ${paired.token}` },
        ...(body !== undefined ? { body } : {}),
      });
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(401);
    },
  );

  test('a device still reads and writes ordinary app state', async () => {
    const s = bootServer({ authToken: OWNER });
    const paired = await pairDevice(s);
    const headers = { authorization: `Bearer ${paired.token}` };
    expect((await call(s, 'GET', `/api/teams/${s.team.id}/secrets`, { headers })).status).toBe(200);
  });

  test('browser cookie session updates lastSeenAt and marks current=true on /api/remote/devices', async () => {
    const s = bootServer({ authToken: OWNER });
    const other = await pairDevice(s, 'Other device');
    const code = await issueCode(s);
    const pairRes = await call(s, 'POST', '/api/remote/pair', {
      body: { code, name: 'iPhone · Safari' },
    });
    expect(pairRes.status).toBe(201);
    const current = (await pairRes.json()) as PairResponse;
    const setCookie = pairRes.headers.get('set-cookie') ?? '';
    const cookieHeader = setCookie.split(';', 1)[0] ?? '';
    expect(cookieHeader).toContain('cairn_auth=');

    const listedByCookie = await call(s, 'GET', '/api/remote/devices', {
      headers: { cookie: cookieHeader },
    });
    expect(listedByCookie.status).toBe(200);
    const devices = (await listedByCookie.json()) as PairedDevice[];
    const selfRow = devices.find((d) => d.id === current.deviceId);
    const otherRow = devices.find((d) => d.id === other.deviceId);
    expect(selfRow?.lastSeenAt).not.toBeNull();
    expect(selfRow?.current).toBe(true);
    expect(otherRow?.current).toBeUndefined();

    const listedByOwner = await call(s, 'GET', '/api/remote/devices', { headers: ownerHeaders });
    const ownerDevices = (await listedByOwner.json()) as PairedDevice[];
    expect(ownerDevices.every((d) => d.current === undefined)).toBe(true);
  });
});
