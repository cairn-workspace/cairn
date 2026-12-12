import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { BROWSER_AUTH_HEADER } from '@cairn/shared';
import { writeOwnerPassword } from '@cairn/shared/owner-password';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDb } from '../src/db/client.js';
import { AUTH_COOKIE, revokeAllExternalBrowserSessions } from '../src/services/browser-session.js';
import { bootServer } from './helpers.js';

const BRIDGE_JS_PATH = resolve(import.meta.dirname, '../../../apps/tauri/src-tauri/src/bridge.js');

function extractCookieValue(setCookieHeader: string | null, name: string): string | null {
  if (!setCookieHeader) return null;
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(setCookieHeader);
  return match?.[1] ?? null;
}

function bootServerOnDisk(opts: {
  dbPath: string;
  homeDir: string;
  dataDir: string;
  authToken: string;
  environmentId: string;
  webOrigin: string;
}) {
  const db = openDb(opts.dbPath);
  revokeAllExternalBrowserSessions(db);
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
  origin: string;
  persistedDeviceTokens: Map<string, string>;
  cookieJarRef: { authCookie: string | null };
  getServer: () => ReturnType<typeof bootServerOnDisk>;
}) {
  const bridgeSource = readFileSync(BRIDGE_JS_PATH, 'utf8');
  const rawFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const resolved = new URL(rawUrl, `${opts.origin}/app/`);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has('sec-fetch-site')) {
      headers.set('sec-fetch-site', resolved.origin === opts.origin ? 'same-origin' : 'cross-site');
    }
    if (resolved.origin === opts.origin && opts.cookieJarRef.authCookie !== null) {
      headers.set('cookie', `${AUTH_COOKIE}=${opts.cookieJarRef.authCookie}`);
    }
    const method = init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET';
    const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
    const res = await opts.getServer().app.request(resolved.toString(), {
      method,
      headers,
      ...(body !== undefined && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD'
        ? { body }
        : {}),
    });
    const setCookie = res.headers.get('set-cookie');
    const nextAuth = extractCookieValue(setCookie, AUTH_COOKIE);
    if (nextAuth !== null) {
      opts.cookieJarRef.authCookie = nextAuth === '' ? null : nextAuth;
    }
    return res;
  };

  const windowObj: Record<string, unknown> = {
    location: {
      protocol: new URL(opts.origin).protocol,
      origin: opts.origin,
      href: `${opts.origin}/app/`,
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
          const key = new URL(args.origin ?? opts.origin).origin;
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

describe('s138 Tauri bridge.js paired device token persistence and automatic session recovery', () => {
  test('captures cairn_dev_* on POST /api/remote/pair and silently restores session across 3 restarts + 1 bundle replacement without opening password gate (both remote and loopback origins)', async () => {
    for (const origin of ['https://cairn.example.com:8443', 'http://127.0.0.1:8788']) {
      const root = makeTestTempDir('s138-bridge-');
      const dbPath = join(root, 'server.db');
      const homeDir = join(root, 'home');
      const dataDir = join(root, 'data');
      const authToken = 'owner-master-s138-bridge';
      const environmentId = 'env-s138-bridge';
      writeOwnerPassword(homeDir, 'owner-secret-password');

      let srv = bootServerOnDisk({
        dbPath,
        homeDir,
        dataDir,
        authToken,
        environmentId,
        webOrigin: origin,
      });

      // Persistent Tauri cairn-host.json store survives app-bundle replacements
      const persistedDeviceTokens = new Map<string, string>();
      const cookieJarRef = { authCookie: null as string | null };

      let win = mountTauriWebviewRuntime({
        origin,
        persistedDeviceTokens,
        cookieJarRef,
        getServer: () => srv,
      });

      const grantRes = await srv.app.request('/api/remote/pairing', {
        method: 'POST',
        headers: { authorization: `Bearer ${authToken}` },
      });
      const { code } = (await grantRes.json()) as { code: string };

      const pairRes = await win.fetch('/api/remote/pair', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
        },
        body: JSON.stringify({ code, name: 'Cairn Tauri Mac', environmentId }),
      });
      expect(pairRes.status).toBe(201);
      expect(persistedDeviceTokens.get(origin)?.startsWith('cairn_dev_')).toBe(true);

      // 3 server restarts
      for (let i = 1; i <= 3; i += 1) {
        srv = bootServerOnDisk({
          dbPath,
          homeDir,
          dataDir,
          authToken,
          environmentId,
          webOrigin: origin,
        });
        const res = await win.fetch('/api/instance', {
          headers: { [BROWSER_AUTH_HEADER]: '1' },
        });
        expect(res.status).toBe(200);
      }

      // 1 app-bundle replacement: new WebView instance with an empty cookie jar, same cairn-host.json
      cookieJarRef.authCookie = null;
      win = mountTauriWebviewRuntime({
        origin,
        persistedDeviceTokens,
        cookieJarRef,
        getServer: () => srv,
      });

      // Protected /api/auth/session or /api/instance triggers automatic coalesced /api/auth/access exchange + retry!
      const sessionProbe = await win.fetch('/api/auth/session', {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      expect(sessionProbe.status).toBe(204);
      expect(cookieJarRef.authCookie).toBeTruthy();

      const instanceRes = await win.fetch('/api/instance', {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      expect(instanceRes.status).toBe(200);

      // Revoking the device clears the stored token cleanly on 401 exchange refusal without infinite retry
      const devicesRes = await win.fetch('/api/remote/devices', {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      const devices = (await devicesRes.json()) as Array<{ id: string; current?: boolean }>;
      const current = devices.find((d) => d.current);
      expect(current).toBeDefined();

      await srv.app.request(`/api/remote/devices/${current?.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${authToken}` },
      });
      cookieJarRef.authCookie = null;

      const afterRevoke = await win.fetch('/api/auth/session', {
        headers: { [BROWSER_AUTH_HEADER]: '1' },
      });
      expect(afterRevoke.status).toBe(401);
      expect(persistedDeviceTokens.has(origin)).toBe(false);
    }
  });
});
