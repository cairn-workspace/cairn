import { join } from 'node:path';
import { BROWSER_AUTH_HEADER, OWNER_PASSWORD_PATH } from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDb } from '../src/db/client.js';
import {
  AUTH_COOKIE,
  revokeAllExternalBrowserSessions,
} from '../src/services/machines/browser-session.js';
import { bootServer } from './helpers.js';

const DEVICE_TOKEN_PATH = '/api/auth/device-token';
const LOCAL_ORIGIN = 'http://127.0.0.1:5173';
const REMOTE_ORIGIN = 'https://cairn.example.com:8443';
const OWNER_PASSWORD = 'owner-secret-password-s143';

function extractCookieValue(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(setCookieHeader);
  return match?.[1] ?? null;
}

function bootServerOnDisk(opts: {
  dbPath: string;
  homeDir: string;
  dataDir: string;
  authToken: string | null;
  environmentId: string;
  webOrigin: string;
  revokeExternal?: boolean;
}) {
  const db = openDb(opts.dbPath);
  if (opts.revokeExternal !== false) {
    revokeAllExternalBrowserSessions(db);
  }
  return bootServer({
    db,
    homeDir: opts.homeDir,
    dataDir: opts.dataDir,
    authToken: opts.authToken,
    loopbackOwner: false,
    vapidKeys: null,
    webOrigin: opts.webOrigin,
    remote: {
      environmentId: opts.environmentId,
      listenHost: '127.0.0.1',
      listenPort: 8787,
    },
  });
}

describe('s143 desktop always holds device token', () => {
  test('enforces auth, same-origin proof, and authToken guards on POST /api/auth/device-token', async () => {
    const root = makeTestTempDir('s143-guard-');
    const homeDir = join(root, 'home');
    writeOwnerPassword(homeDir, OWNER_PASSWORD);
    const srv = bootServerOnDisk({
      dbPath: join(root, 'server.db'),
      homeDir,
      dataDir: join(root, 'data'),
      authToken: 'owner-master-s143-guard',
      environmentId: 'env-s143-guard',
      webOrigin: REMOTE_ORIGIN,
    });

    const unauth = await srv.app.request(`${REMOTE_ORIGIN}${DEVICE_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(unauth.status).toBe(401);

    const login = await srv.app.request(`${REMOTE_ORIGIN}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    const cookie = extractCookieValue(login.headers.get('set-cookie'), AUTH_COOKIE);
    expect(cookie).not.toBeNull();

    const noHeader = await srv.app.request(`${REMOTE_ORIGIN}${DEVICE_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        cookie: `${AUTH_COOKIE}=${cookie}`,
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
      },
    });
    expect(noHeader.status).toBe(403);

    const crossSite = await srv.app.request(`${REMOTE_ORIGIN}${DEVICE_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        cookie: `${AUTH_COOKIE}=${cookie}`,
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'cross-site',
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(crossSite.status).toBe(403);

    const ok = await srv.app.request(`${REMOTE_ORIGIN}${DEVICE_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        cookie: `${AUTH_COOKIE}=${cookie}`,
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { token: string; deviceId: string };
    expect(body.token.startsWith('cairn_dev_')).toBe(true);

    const noAuthSrv = bootServerOnDisk({
      dbPath: join(root, 'noauth.db'),
      homeDir,
      dataDir: join(root, 'data2'),
      authToken: null,
      environmentId: 'env-noauth',
      webOrigin: LOCAL_ORIGIN,
    });
    const noAuth = await noAuthSrv.app.request(`${LOCAL_ORIGIN}${DEVICE_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        origin: LOCAL_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
    });
    expect(noAuth.status).toBe(409);
  });
});
