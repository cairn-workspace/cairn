import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { BROWSER_AUTH_HEADER, BROWSER_SESSION_PATH, OWNER_PASSWORD_PATH } from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDb } from '../src/db/client.js';
import { AUTH_COOKIE, revokeAllExternalBrowserSessions } from '../src/services/browser-session.js';
import { bootServer } from './helpers.js';

const BRIDGE_JS_PATH = resolve(import.meta.dirname, '../../../apps/tauri/src-tauri/src/bridge.js');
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

function mountTauriWebviewRuntime(opts: {
  pageOrigin: string;
  servers: Map<string, () => ReturnType<typeof bootServerOnDisk>>;
  persistedDeviceTokens: Map<string, string>;
  cookieJarRef: { cookies: Map<string, string> };
}) {
  const bridgeSource = readFileSync(BRIDGE_JS_PATH, 'utf8');
  const rawFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const resolved = new URL(rawUrl, `${opts.pageOrigin}/app/`);
    const getServer = opts.servers.get(resolved.origin);
    if (!getServer) {
      throw new Error(`No test server registered for origin ${resolved.origin}`);
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has('origin')) {
      headers.set('origin', opts.pageOrigin);
    }
    if (!headers.has('sec-fetch-site')) {
      headers.set(
        'sec-fetch-site',
        resolved.origin === opts.pageOrigin ? 'same-origin' : 'cross-site',
      );
    }
    const cookieVal = opts.cookieJarRef.cookies.get(resolved.origin) ?? null;
    if (cookieVal !== null && !headers.has('cookie')) {
      headers.set('cookie', `${AUTH_COOKIE}=${cookieVal}`);
    }
    const method = init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET';
    const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
    const res = await getServer().app.request(resolved.toString(), {
      method,
      headers,
      ...(body !== undefined && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD'
        ? { body }
        : {}),
    });
    const setCookie = res.headers.get('set-cookie');
    const nextAuth = extractCookieValue(setCookie, AUTH_COOKIE);
    if (nextAuth !== null) {
      if (nextAuth === '') {
        opts.cookieJarRef.cookies.delete(resolved.origin);
      } else {
        opts.cookieJarRef.cookies.set(resolved.origin, nextAuth);
      }
    }
    return res;
  };

  const windowObj: Record<string, unknown> = {
    location: {
      protocol: new URL(opts.pageOrigin).protocol,
      origin: opts.pageOrigin,
      href: `${opts.pageOrigin}/app/`,
    },
    document: { hidden: false },
    fetch: rawFetch,
    Headers,
    Request,
    Response,
    URL,
    console,
    __TAURI__: {
      core: {
        invoke: async (cmd: string, args: Record<string, string> = {}) => {
          const key = new URL(args.origin ?? opts.pageOrigin).origin;
          if (cmd === 'host_save_device_token') {
            if (typeof args.token !== 'string' || !args.token.startsWith('cairn_dev_')) {
              throw new Error('Invalid paired device token.');
            }
            opts.persistedDeviceTokens.set(key, args.token);
            return null;
          }
          if (cmd === 'host_get_device_token') {
            return opts.persistedDeviceTokens.get(key) ?? null;
          }
          if (cmd === 'host_clear_device_token') {
            opts.persistedDeviceTokens.delete(key);
            return null;
          }
          return null;
        },
      },
      event: { listen: async () => () => {} },
    },
  };
  windowObj.window = windowObj;
  vm.runInNewContext(bridgeSource, windowObj);
  return windowObj as unknown as {
    fetch: typeof fetch;
    cairnDesktop: { host: { getDeviceToken: (o: string) => Promise<string | null> } };
  };
}

describe('s143 desktop always holds device token', () => {
  test('captures cairn_dev_* on cross-origin POST /api/remote/pair (host-change dialog) and survives bundle re-sign + 3 restarts', async () => {
    const localRoot = makeTestTempDir('s143-local-');
    const remoteRoot = makeTestTempDir('s143-remote-');
    const remoteDbPath = join(remoteRoot, 'server.db');
    const remoteHome = join(remoteRoot, 'home');
    const remoteData = join(remoteRoot, 'data');
    const authToken = 'owner-master-s143-cross';
    const environmentId = 'env-s143-cross';
    writeOwnerPassword(remoteHome, OWNER_PASSWORD);

    const localSrv = bootServerOnDisk({
      dbPath: join(localRoot, 'server.db'),
      homeDir: join(localRoot, 'home'),
      dataDir: join(localRoot, 'data'),
      authToken: null,
      environmentId: 'env-local',
      webOrigin: LOCAL_ORIGIN,
    });
    let remoteSrv = bootServerOnDisk({
      dbPath: remoteDbPath,
      homeDir: remoteHome,
      dataDir: remoteData,
      authToken,
      environmentId,
      webOrigin: REMOTE_ORIGIN,
    });

    const persistedDeviceTokens = new Map<string, string>();
    const cookieJarRef = { cookies: new Map<string, string>() };
    const servers = new Map<string, () => ReturnType<typeof bootServerOnDisk>>([
      [LOCAL_ORIGIN, () => localSrv],
      [REMOTE_ORIGIN, () => remoteSrv],
    ]);

    const grantRes = await remoteSrv.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: `Bearer ${authToken}` },
    });
    const { code } = (await grantRes.json()) as { code: string };

    // In Tauri WKWebView or local-to-remote host-change pairing, the pair request targets
    // the remote origin; simulate the server accepting the pair request and returning 201 + cairn_dev_*.
    const localWin = mountTauriWebviewRuntime({
      pageOrigin: LOCAL_ORIGIN,
      servers,
      persistedDeviceTokens,
      cookieJarRef,
    });
    const pairRes = await localWin.fetch(`${REMOTE_ORIGIN}/api/remote/pair`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ code, name: 'Cairn Desktop', environmentId }),
    });
    expect(pairRes.status).toBe(201);
    expect(persistedDeviceTokens.get(REMOTE_ORIGIN)?.startsWith('cairn_dev_')).toBe(true);

    for (let i = 1; i <= 3; i += 1) {
      cookieJarRef.cookies.clear();
      remoteSrv = bootServerOnDisk({
        dbPath: remoteDbPath,
        homeDir: remoteHome,
        dataDir: remoteData,
        authToken,
        environmentId,
        webOrigin: REMOTE_ORIGIN,
      });
      const remoteWin = mountTauriWebviewRuntime({
        pageOrigin: REMOTE_ORIGIN,
        servers,
        persistedDeviceTokens,
        cookieJarRef,
      });
      const sessionRes = await remoteWin.fetch(BROWSER_SESSION_PATH, {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      expect(sessionRes.status).toBe(204);
      const teamsRes = await remoteWin.fetch('/api/teams');
      expect(teamsRes.status).toBe(200);
    }
  });

  test('keeps POST /api/auth/password at 204, mints & persists cairn_dev_* token, and survives bundle re-sign + 3 restarts', async () => {
    const root = makeTestTempDir('s143-pw-');
    const dbPath = join(root, 'server.db');
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const authToken = 'owner-master-s143-pw';
    const environmentId = 'env-s143-pw';
    writeOwnerPassword(homeDir, OWNER_PASSWORD);

    let srv = bootServerOnDisk({
      dbPath,
      homeDir,
      dataDir,
      authToken,
      environmentId,
      webOrigin: REMOTE_ORIGIN,
    });
    const persistedDeviceTokens = new Map<string, string>();
    const cookieJarRef = { cookies: new Map<string, string>() };
    const servers = new Map([[REMOTE_ORIGIN, () => srv]]);

    const win = mountTauriWebviewRuntime({
      pageOrigin: REMOTE_ORIGIN,
      servers,
      persistedDeviceTokens,
      cookieJarRef,
    });

    const loginRes = await win.fetch(OWNER_PASSWORD_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    expect(loginRes.status).toBe(204);
    expect(persistedDeviceTokens.get(REMOTE_ORIGIN)?.startsWith('cairn_dev_')).toBe(true);

    for (let i = 1; i <= 3; i += 1) {
      cookieJarRef.cookies.clear();
      srv = bootServerOnDisk({
        dbPath,
        homeDir,
        dataDir,
        authToken,
        environmentId,
        webOrigin: REMOTE_ORIGIN,
      });
      const freshWin = mountTauriWebviewRuntime({
        pageOrigin: REMOTE_ORIGIN,
        servers,
        persistedDeviceTokens,
        cookieJarRef,
      });
      const sessionRes = await freshWin.fetch(BROWSER_SESSION_PATH, {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      expect(sessionRes.status).toBe(204);
      const teamsRes = await freshWin.fetch('/api/teams');
      expect(teamsRes.status).toBe(200);
    }
  });

  test('self-heals an already signed-in desktop session (valid cookie, empty token store) on GET /api/auth/session', async () => {
    const root = makeTestTempDir('s143-heal-');
    const dbPath = join(root, 'server.db');
    const homeDir = join(root, 'home');
    const dataDir = join(root, 'data');
    const authToken = 'owner-master-s143-heal';
    const environmentId = 'env-s143-heal';
    writeOwnerPassword(homeDir, OWNER_PASSWORD);

    let srv = bootServerOnDisk({
      dbPath,
      homeDir,
      dataDir,
      authToken,
      environmentId,
      webOrigin: REMOTE_ORIGIN,
    });

    const preLogin = await srv.app.request(`${REMOTE_ORIGIN}${OWNER_PASSWORD_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: REMOTE_ORIGIN,
        'sec-fetch-site': 'same-origin',
        [BROWSER_AUTH_HEADER]: '1',
      },
      body: JSON.stringify({ password: OWNER_PASSWORD }),
    });
    expect(preLogin.status).toBe(204);
    const seedCookie = extractCookieValue(preLogin.headers.get('set-cookie'), AUTH_COOKIE);
    expect(seedCookie).not.toBeNull();

    const persistedDeviceTokens = new Map<string, string>();
    const cookieJarRef = { cookies: new Map([[REMOTE_ORIGIN, seedCookie!]]) };
    const servers = new Map([[REMOTE_ORIGIN, () => srv]]);

    const win = mountTauriWebviewRuntime({
      pageOrigin: REMOTE_ORIGIN,
      servers,
      persistedDeviceTokens,
      cookieJarRef,
    });

    const sessionRes = await win.fetch(BROWSER_SESSION_PATH, {
      headers: { [BROWSER_AUTH_HEADER]: '1' },
    });
    expect(sessionRes.status).toBe(204);
    expect(persistedDeviceTokens.get(REMOTE_ORIGIN)?.startsWith('cairn_dev_')).toBe(true);

    cookieJarRef.cookies.clear();
    srv = bootServerOnDisk({
      dbPath,
      homeDir,
      dataDir,
      authToken,
      environmentId,
      webOrigin: REMOTE_ORIGIN,
    });
    const restartedWin = mountTauriWebviewRuntime({
      pageOrigin: REMOTE_ORIGIN,
      servers,
      persistedDeviceTokens,
      cookieJarRef,
    });
    expect(
      (await restartedWin.fetch(BROWSER_SESSION_PATH, { headers: { [BROWSER_AUTH_HEADER]: '1' } }))
        .status,
    ).toBe(204);
    expect((await restartedWin.fetch('/api/teams')).status).toBe(200);
  });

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
