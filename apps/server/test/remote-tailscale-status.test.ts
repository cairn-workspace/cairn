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
});
