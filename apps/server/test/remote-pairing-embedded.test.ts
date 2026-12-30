import { mkdirSync, writeFileSync } from 'node:fs';
import { type NetworkInterfaceInfo, networkInterfaces as osNetworkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  ACCESS_TOKEN_FILE_NAME,
  BROWSER_AUTH_HEADER,
  DEVICE_TOKEN_PREFIX,
  formatAccessTokenFile,
  OWNER_PASSWORD_PATH,
  OWNER_PASSWORD_SETTING_PATH,
} from '@cairn/shared';
import { parseHostPairingLink } from '@cairn/shared/e2ee-relay';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createServerLogger } from '../src/lib/logger.js';
import { pickPreferredPairingOrigin } from '../src/lib/remote-routes.js';
import { createApp } from '../src/system/app.js';
import { loadConfig } from '../src/system/config.js';
import { bootServer } from './helpers.js';

const OWNER = 'remote-pairing-embedded-owner-0123456789abcdef';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

describe('pickPreferredPairingOrigin single source of truth (#8138)', () => {
  test('never returns loopback or cairn.local and ranks HTTPS caller > HTTPS tailnet > HTTPS lan > HTTP caller > HTTP tailnet > HTTP lan', () => {
    expect(pickPreferredPairingOrigin([], 'http://127.0.0.1:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://localhost:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://[::1]:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'https://cairn.local')).toBeNull();

    expect(
      pickPreferredPairingOrigin(
        [
          { kind: 'lan', url: 'http://192.168.1.20:8787' },
          { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        ],
        'http://127.0.0.1:8787',
      ),
    ).toBe('http://100.64.0.10:8787');

    expect(
      pickPreferredPairingOrigin(
        [
          { kind: 'tailnet', url: 'https://macbook.tail123.ts.net' },
          { kind: 'lan', url: 'http://192.168.1.20:8787' },
          { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        ],
        'http://127.0.0.1:8787',
      ),
    ).toBe('https://macbook.tail123.ts.net');

    expect(
      pickPreferredPairingOrigin(
        [
          { kind: 'lan', url: 'http://192.168.1.20:8787' },
          { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        ],
        'https://cairn.example.com',
      ),
    ).toBe('https://cairn.example.com');
  });
});

describe('POST /api/remote/pairing reachable URL and hostPairingLink (#8138)', () => {
  test('returns real Tailscale/LAN serverUrl, routes, and cairn://pair hostPairingLink when called over loopback on a 0.0.0.0 server', async () => {
    const s = bootServer({
      authToken: OWNER,
      remote: {
        listenHost: '0.0.0.0',
        listenPort: 8787,
        networkInterfaces: () => ({
          lo0: [ipv4('127.0.0.1', true)],
          en0: [ipv4('192.168.1.20')],
          utun3: [ipv4('100.64.0.10')],
        }),
        tailscaleServeStatus: async () => null,
      },
    });
    try {
      const res = await s.app.request('http://127.0.0.1:8787/api/remote/pairing', {
        method: 'POST',
        headers: ownerHeaders,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        code: string;
        environmentId: string;
        serverUrl: string | null;
        routes: Array<{ kind: string; url: string }>;
        hostPairingLink?: string;
      };
      expect(body.serverUrl).toBe('http://100.64.0.10:8787');
      expect(body.routes).toEqual([
        { kind: 'lan', url: 'http://192.168.1.20:8787' },
        { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
      ]);
      expect(body.hostPairingLink).toBeTypeOf('string');
      expect(body.hostPairingLink).not.toContain('127.0.0.1');
      const parsed = parseHostPairingLink(body.hostPairingLink ?? '');
      expect(parsed?.url).toBe('http://100.64.0.10:8787');
      expect(parsed?.code).toBe(body.code);
      expect(parsed?.environmentId).toBe(body.environmentId);
    } finally {
      s.dispose();
    }
  });

  test('omits hostPairingLink and sets serverUrl=null instead of returning 127.0.0.1 when no non-loopback route exists', async () => {
    const s = bootServer({
      authToken: OWNER,
      remote: {
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({ lo0: [ipv4('127.0.0.1', true)] }),
        tailscaleServeStatus: async () => null,
      },
    });
    try {
      const res = await s.app.request('http://127.0.0.1:8787/api/remote/pairing', {
        method: 'POST',
        headers: ownerHeaders,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        serverUrl: string | null;
        routes: unknown[];
        hostPairingLink?: string;
      };
      expect(body.serverUrl).toBeNull();
      expect(body.routes).toEqual([]);
      expect(body.hostPairingLink).toBeUndefined();
    } finally {
      s.dispose();
    }
  });
});

describe('embedded desktop server live HTTP 0.0.0.0 + token auth pairing end-to-end (#8138)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test('real 0.0.0.0 listener with <home>/token serves pairing & password APIs (not 409), blocks unauthenticated remote peers, and admits paired phone', async () => {
    const home = makeTestTempDir('cairn-embedded-pair-');
    cleanups.push(() => {
      releaseTestTempDir(home);
    });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile(OWNER), {
      mode: 0o600,
    });

    const config = loadConfig({
      homeDir: home,
      dataDir: join(home, 'server'),
      dbPath: join(home, 'server', 'server.db'),
      host: '0.0.0.0',
      port: 0,
      authOff: false,
      authToken: OWNER,
    });
    const logEntries: string[] = [];
    const logger = createServerLogger(
      [OWNER],
      { level: 'debug' },
      {
        write(line: string) {
          logEntries.push(line);
        },
      },
    );

    const s = bootServer({
      homeDir: home,
      dataDir: config.dataDir,
      authToken: config.authToken,
      loopbackOwner: true,
      logger,
      remote: {
        listenHost: '0.0.0.0',
        listenPort: 0,
        networkInterfaces: () => ({
          lo0: [ipv4('127.0.0.1', true)],
          en0: [ipv4('192.168.1.44')],
          utun3: [ipv4('100.64.0.10')],
        }),
        tailscaleServeStatus: async () => null,
      },
    });
    cleanups.push(() => s.dispose());

    const app = createApp(s.ctx, logger);
    let boundPort = 0;
    const httpServer = serve({ fetch: app.fetch, hostname: '0.0.0.0', port: 0 }, (info) => {
      boundPort = info.port;
      if (s.ctx.remote) s.ctx.remote.listenPort = info.port;
    });
    await new Promise<void>((resolve) => {
      if (boundPort > 0) resolve();
      else httpServer.once('listening', () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        }),
    );

    const loopbackUrl = `http://127.0.0.1:${boundPort}`;
    // If this host has a real non-loopback IPv4 interface (LAN/Tailscale), exercise it too.
    let realNonLoopbackIp: string | null = null;
    for (const entries of Object.values(osNetworkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
          realNonLoopbackIp = entry.address;
          break;
        }
      }
      if (realNonLoopbackIp !== null) break;
    }
    const remoteBaseUrl =
      realNonLoopbackIp !== null ? `http://${realNonLoopbackIp}:${boundPort}` : loopbackUrl;

    // 1. Desktop owner issues pairing code & sets password without 409.
    const pairingRes = await fetch(`${loopbackUrl}/api/remote/pairing`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    expect(pairingRes.status).toBe(201);
    const pairing = (await pairingRes.json()) as {
      code: string;
      environmentId: string;
      serverUrl: string | null;
      hostPairingLink?: string;
    };
    expect(pairing.serverUrl).toBe(`http://100.64.0.10:${boundPort}`);
    expect(pairing.hostPairingLink).toContain(`100.64.0.10%3A${boundPort}`);
    expect(pairing.hostPairingLink).not.toContain('127.0.0.1');

    const secretPassword = ['cairn', 'remote', 'test', '8138'].join('-');
    const pwSetRes = await fetch(`${loopbackUrl}${OWNER_PASSWORD_SETTING_PATH}`, {
      method: 'PUT',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ password: secretPassword }),
    });
    expect(pwSetRes.status).toBe(204);

    // 2. Unauthenticated remote peer is rejected with 401 and leaks zero secret material.
    const unauthRes = await fetch(`${remoteBaseUrl}/api/bootstrap`, {
      headers: realNonLoopbackIp !== null ? {} : { 'x-forwarded-for': '192.168.1.99' },
    });
    expect(unauthRes.status).toBe(401);
    const unauthText = await unauthRes.text();
    expect(unauthText).not.toContain(OWNER);

    // Wrong pairing code & wrong password return 401 without leaking secrets.
    const badCodeRes = await fetch(`${remoteBaseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
      body: JSON.stringify({ code: 'invalid-pair-code-8138', name: 'Bad Phone' }),
    });
    expect(badCodeRes.status).toBe(401);
    const badCodeText = await badCodeRes.text();
    expect(badCodeText).not.toContain(OWNER);
    expect(badCodeText).not.toContain(pairing.code);

    const badPwRes = await fetch(`${remoteBaseUrl}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [BROWSER_AUTH_HEADER]: '1' },
      body: JSON.stringify({ password: 'wrong-password-8138', deviceName: 'Bad Phone' }),
    });
    expect(badPwRes.status).toBe(401);
    const badPwText = await badPwRes.text();
    expect(badPwText).not.toContain(OWNER);
    expect(badPwText).not.toContain(secretPassword);

    // 3. Phone redeems pairing code over the real routable address and unlocks /api/bootstrap.
    const pairRes = await fetch(`${remoteBaseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({
        code: pairing.code,
        name: 'Ian iPhone',
        environmentId: pairing.environmentId,
      }),
    });
    expect(pairRes.status).toBe(201);
    const paired = (await pairRes.json()) as { token: string; deviceId: string };
    expect(paired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);

    const bootstrapRes = await fetch(`${remoteBaseUrl}/api/bootstrap`, {
      headers: {
        authorization: `Bearer ${paired.token}`,
        ...(realNonLoopbackIp !== null ? {} : { 'x-forwarded-for': '192.168.1.99' }),
      },
    });
    expect(bootstrapRes.status).toBe(200);

    // 4. Phone can also sign in with owner password and receive a paired device token.
    const pwSignInRes = await fetch(`${remoteBaseUrl}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({
        password: secretPassword,
        deviceName: 'Ian iPad',
      }),
    });
    expect(pwSignInRes.status).toBe(201);
    const pwPaired = (await pwSignInRes.json()) as { token: string; deviceId: string };
    expect(pwPaired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);

    const devicesRes = await fetch(`${loopbackUrl}/api/remote/devices`, {
      headers: ownerHeaders,
    });
    expect(devicesRes.status).toBe(200);
    const devices = (await devicesRes.json()) as Array<{ name: string }>;
    expect(devices.map((d) => d.name).sort()).toEqual(['Ian iPad', 'Ian iPhone']);

    // 5. Security red line: logs never contain owner token, pairing code, password, or device tokens.
    const serializedLogs = logEntries.join('\n');
    expect(serializedLogs).not.toContain(OWNER);
    expect(serializedLogs).not.toContain(pairing.code);
    expect(serializedLogs).not.toContain(secretPassword);
    expect(serializedLogs).not.toContain(paired.token);
    expect(serializedLogs).not.toContain(pwPaired.token);
  });
});
