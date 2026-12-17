import { tailscaleAccessSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { bootServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s164d-tailscale';
const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

describe('s164d: /api/remote/tailscale returns structured TailscaleAccess instead of 404', () => {
  test('GET /api/remote/tailscale returns 200 ready when tailscale serve exposes this server', async () => {
    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: {
        environmentId: 'env-s164d-ready',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({}),
        tailscaleServeStatus: async () =>
          JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: {
              'cairn-box.tail123.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
              },
            },
          }),
      },
    });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/remote/tailscale', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = tailscaleAccessSchema.parse(await res.json());
    expect(body).toEqual({
      state: 'ready',
      url: 'https://cairn-box.tail123.ts.net',
      consentUrl: null,
    });
  });

  test('GET /api/remote/tailscale returns 200 not-installed (never 404) when tailscale is unavailable', async () => {
    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: {
        environmentId: 'env-s164d-unavail',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({}),
        tailscaleServeStatus: async () => null,
      },
    });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/remote/tailscale', {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = tailscaleAccessSchema.parse(await res.json());
    expect(body).toEqual({
      state: 'not-installed',
      url: null,
      consentUrl: null,
    });
  });

  test('POST /api/remote/tailscale returns 200 structured TailscaleAccess when authorized', async () => {
    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: {
        environmentId: 'env-s164d-post',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({}),
        tailscaleServeStatus: async () => '{}',
      },
    });
    disposables.push(() => s.dispose());

    const res = await s.app.request('/api/remote/tailscale', {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = tailscaleAccessSchema.parse(await res.json());
    expect(body).toEqual({
      state: 'off',
      url: null,
      consentUrl: null,
    });
  });

  test('caches and coalesces Tailscale serve & binary probe across routes and invalidates on POST and ?refresh=1', async () => {
    let serveCalls = 0;
    let probeCalls = 0;
    let serveReady = false;
    let connected = false;
    let releaseFirstServe!: () => void;
    const firstServeGate = new Promise<void>((resolve) => {
      releaseFirstServe = resolve;
    });

    const readyServeJson = JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: {
        'cairn-box.tail123.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
        },
      },
    });

    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: {
        environmentId: 'env-f6-cache',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({}),
        tailscaleServeStatus: async () => {
          serveCalls += 1;
          if (serveCalls === 1) await firstServeGate;
          return serveReady ? readyServeJson : '{}';
        },
        tailscaleBinaryProbe: async () => {
          probeCalls += 1;
          return { installed: true, connected };
        },
      },
    });
    disposables.push(() => s.dispose());

    const headers = { authorization: `Bearer ${OWNER_TOKEN}` };
    const p1 = s.app.request('/api/remote/tailscale', { headers });
    const p2 = s.app.request('/api/remote/tailscale', { headers });
    const pRoutes = s.app.request('/api/remote/routes', { headers });
    releaseFirstServe();

    const [r1, r2, rRoutes] = await Promise.all([p1, p2, pRoutes]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(rRoutes.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(tailscaleAccessSchema.parse(await r1.json()).state).toBe('not-connected');
    expect(tailscaleAccessSchema.parse(await r2.json()).state).toBe('not-connected');
    expect(serveCalls).toBe(1);
    expect(probeCalls).toBe(1);

    const r3 = await s.app.request('/api/remote/tailscale', { headers });
    expect(tailscaleAccessSchema.parse(await r3.json()).state).toBe('not-connected');
    expect(serveCalls).toBe(1);
    expect(probeCalls).toBe(1);

    connected = true;
    const refreshedTs = await s.app.request('/api/remote/tailscale?refresh=1', { headers });
    expect(tailscaleAccessSchema.parse(await refreshedTs.json()).state).toBe('off');
    expect(serveCalls).toBe(2);
    expect(probeCalls).toBe(2);

    const refreshedRoutes = await s.app.request('/api/remote/routes?refresh=true', { headers });
    expect(refreshedRoutes.status).toBe(200);
    expect(serveCalls).toBe(3);

    serveReady = true;
    const postRes = await s.app.request('/api/remote/tailscale', {
      method: 'POST',
      headers,
    });
    expect(postRes.status).toBe(200);
    expect(tailscaleAccessSchema.parse(await postRes.json())).toEqual({
      state: 'ready',
      url: 'https://cairn-box.tail123.ts.net',
      consentUrl: null,
    });
    expect(serveCalls).toBe(4);
    expect(probeCalls).toBe(2);

    const postGet = await s.app.request('/api/remote/tailscale', { headers });
    expect(tailscaleAccessSchema.parse(await postGet.json()).state).toBe('ready');
    const postRoutes = await s.app.request('/api/remote/routes', { headers });
    const postRoutesBody = (await postRoutes.json()) as { routes: Array<{ url: string }> };
    expect(postRoutesBody.routes.some((r) => r.url === 'https://cairn-box.tail123.ts.net')).toBe(
      true,
    );
    expect(serveCalls).toBe(4);
  });

  test('GET /api/remote/lan/hosts caches, coalesces concurrent requests, supports ?refresh=1, and keeps no-store', async () => {
    let browseCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const s = bootServer({
      authToken: OWNER_TOKEN,
      remote: {
        environmentId: 'env-f6-lan',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        networkInterfaces: () => ({}),
        browseLanHosts: async () => {
          browseCalls += 1;
          if (browseCalls === 1) await firstGate;
          return [
            {
              hostName: `host-${browseCalls}`,
              address: '192.168.1.40',
              port: 8787,
              version: '0.1.0',
              instanceId: `peer-${browseCalls}`,
              url: 'http://192.168.1.40:8787',
              source: 'lan',
            },
          ];
        },
      },
    });
    disposables.push(() => s.dispose());

    const headers = { authorization: `Bearer ${OWNER_TOKEN}` };
    const p1 = s.app.request('/api/remote/lan/hosts', { headers });
    const p2 = s.app.request('/api/remote/lan/hosts', { headers });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(r1.headers.get('etag')).toBeNull();
    expect(
      ((await r1.json()) as { hosts: Array<{ instanceId: string }> }).hosts[0]?.instanceId,
    ).toBe('peer-1');
    expect(
      ((await r2.json()) as { hosts: Array<{ instanceId: string }> }).hosts[0]?.instanceId,
    ).toBe('peer-1');
    expect(browseCalls).toBe(1);

    const r3 = await s.app.request('/api/remote/lan/hosts', { headers });
    expect(
      ((await r3.json()) as { hosts: Array<{ instanceId: string }> }).hosts[0]?.instanceId,
    ).toBe('peer-1');
    expect(browseCalls).toBe(1);

    const rRefresh = await s.app.request('/api/remote/lan/hosts?refresh=1', { headers });
    expect(
      ((await rRefresh.json()) as { hosts: Array<{ instanceId: string }> }).hosts[0]?.instanceId,
    ).toBe('peer-2');
    expect(browseCalls).toBe(2);
  });
});
