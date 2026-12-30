import { join } from 'node:path';
import { BROWSER_AUTH_HEADER } from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import {
  AUTH_COOKIE,
  revokeAllExternalBrowserSessions,
} from '../src/services/machines/browser-session.js';
import { bootServer } from './helpers.js';

function extractCookieValue(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(setCookieHeader);
  return match?.[1] ?? null;
}

function bootPersistentRemoteServer(opts: {
  dbPath: string;
  homeDir: string;
  dataDir: string;
  authToken: string;
  environmentId: string;
}) {
  const db = openDbWithHandle(opts.dbPath).db;
  // Mirror apps/server/src/index.ts startup: external password/access sessions are revoked on boot,
  // while paired device sessions and paired_device rows persist across deploys/restarts.
  revokeAllExternalBrowserSessions(db);
  return bootServer({
    db,
    homeDir: opts.homeDir,
    dataDir: opts.dataDir,
    authToken: opts.authToken,
    loopbackOwner: false,
    vapidKeys: null,
    webOrigin: 'cairn.example.com',
    remote: {
      environmentId: opts.environmentId,
      listenHost: '127.0.0.1',
      listenPort: 8787,
    },
  });
}

describe('s138 paired desktop never asks for password across restarts or app bundle replacement', () => {
  test('exchanges persisted cairn_dev_* token via POST /api/auth/access without Cloudflare Access and survives 3 server restarts + 1 app-bundle cookie wipe', async () => {
    const root = makeTestTempDir('s138-paired-desktop-');
    const dbPath = join(root, 'server.db');
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const authToken = 'owner-master-token-s138';
    const environmentId = 'env-tw-prod-s138';

    writeOwnerPassword(homeDir, 'correct-horse-battery-staple');

    // Boot #1: Owner issues a pairing code, desktop pairs via POST /api/remote/pair
    let srv = bootPersistentRemoteServer({ dbPath, homeDir, dataDir, authToken, environmentId });

    const grantRes = await srv.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(grantRes.status).toBe(201);
    const grant = (await grantRes.json()) as { code: string; environmentId: string };

    const pairRes = await srv.app.request('/api/remote/pair', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({
        code: grant.code,
        name: 'Cairn Desktop (macOS)',
        environmentId,
      }),
    });
    expect(pairRes.status).toBe(201);
    const paired = (await pairRes.json()) as {
      token: string;
      deviceId: string;
      environmentId: string;
    };
    expect(paired.token.startsWith('cairn_dev_')).toBe(true);

    let cookieJar = extractCookieValue(pairRes.headers.get('set-cookie'), AUTH_COOKIE);
    expect(cookieJar).toBeTruthy();

    //Restart #1, #2, #3 with intact cookie jar: device session stays valid across deploys
    for (let restart = 1; restart <= 3; restart += 1) {
      srv = bootPersistentRemoteServer({ dbPath, homeDir, dataDir, authToken, environmentId });

      const healthRes = await srv.app.request('/api/instance', {
        headers: {
          cookie: `${AUTH_COOKIE}=${cookieJar}`,
          [BROWSER_AUTH_HEADER]: '1',
        },
      });
      expect(healthRes.status).toBe(200);

      const gateRes = await srv.app.request('/api/auth/clerk/config?gate=1', {
        headers: { cookie: `${AUTH_COOKIE}=${cookieJar}` },
      });
      expect(gateRes.status).toBe(200);
      expect(await gateRes.json()).toMatchObject({
        authenticated: true,
        passwordSet: true,
      });
    }

    // Simulate 1 app-bundle replacement (e.g. Electron -> Tauri cutover or WKWebView cookie eviction):
    // Cookie jar is now empty, while Tauri host store retained `paired.token`.
    cookieJar = null;

    const unauthedSessionProbe = await srv.app.request('/api/auth/session', {
      headers: { [BROWSER_AUTH_HEADER]: '1' },
    });
    expect(unauthedSessionProbe.status).toBe(401);

    // Client exchanges persisted cairn_dev_* token at POST /api/auth/access (same-origin)
    const exchangeRes = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${paired.token}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(exchangeRes.status).toBe(200);
    expect(await exchangeRes.json()).toEqual({ ok: true });

    cookieJar = extractCookieValue(exchangeRes.headers.get('set-cookie'), AUTH_COOKIE);
    expect(cookieJar).toBeTruthy();

    // Immediately after exchange, cookie-only requests succeed with zero password prompt
    const postBundleReplaceHealth = await srv.app.request('/api/instance', {
      headers: {
        cookie: `${AUTH_COOKIE}=${cookieJar}`,
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(postBundleReplaceHealth.status).toBe(200);

    const devicesRes = await srv.app.request('/api/remote/devices', {
      headers: {
        cookie: `${AUTH_COOKIE}=${cookieJar}`,
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(devicesRes.status).toBe(200);
    const devices = (await devicesRes.json()) as Array<{ id: string; current?: boolean }>;
    expect(devices).toContainEqual(expect.objectContaining({ id: paired.deviceId, current: true }));
  });

  test('rejects invalid, non-device, cross-site, or revoked device tokens on POST /api/auth/access', async () => {
    const root = makeTestTempDir('s138-paired-revoke-');
    const dbPath = join(root, 'server.db');
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const authToken = 'owner-master-token-s138-2';
    const environmentId = 'env-tw-prod-s138-2';

    const srv = bootPersistentRemoteServer({ dbPath, homeDir, dataDir, authToken, environmentId });

    // Without accessVerifier and without Bearer cairn_dev_*, POST /api/auth/access still returns 404
    const noHeaderRes = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(noHeaderRes.status).toBe(404);

    // Owner master token is NOT accepted on /api/auth/access (scoped strictly to cairn_dev_* device tokens)
    const masterAttempt = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${authToken}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(masterAttempt.status).toBe(404);

    // Bogus cairn_dev_* token returns 401
    const bogusAttempt = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: {
        authorization: 'Bearer cairn_dev_00000000000000000000000000000000',
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(bogusAttempt.status).toBe(401);

    // Pair a real device, confirm cross-site is rejected (403), then revoke it and confirm 401
    const grantRes = await srv.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: `Bearer ${authToken}` },
    });
    const { code } = (await grantRes.json()) as { code: string };
    const pairRes = await srv.app.request('/api/remote/pair', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ code, name: 'Test Mac', environmentId }),
    });
    const paired = (await pairRes.json()) as { token: string; deviceId: string };

    const crossSiteAttempt = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${paired.token}`,
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(crossSiteAttempt.status).toBe(403);

    const revokeRes = await srv.app.request(`/api/remote/devices/${paired.deviceId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(revokeRes.status).toBe(204);

    const revokedAttempt = await srv.app.request('/api/auth/access', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${paired.token}`,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(revokedAttempt.status).toBe(401);
  });
});
