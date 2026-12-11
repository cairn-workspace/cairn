import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildRemoteRoutes, createCachedTailscaleServeReader } from '../src/lib/remote-routes.js';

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

describe('buildRemoteRoutes', () => {
  it('excludes proxy fake-IP addresses in 198.18.0.0/15, link-local, and docker bridge', () => {
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        lo0: [ipv4('127.0.0.1', true)],
        en0: [ipv4('10.140.0.3'), ipv4('192.168.1.5')],
        utun4: [ipv4('198.18.0.1'), ipv4('198.19.255.1')],
        utun5: [ipv4('169.254.12.34')],
        docker0: [ipv4('172.17.0.1')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'lan', url: 'http://192.168.1.5:8787' },
    ]);
  });

  it('classifies Tailscale CGNAT addresses in 100.64.0.0/10 as tailnet instead of lan', () => {
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        en0: [ipv4('10.140.0.3')],
        utun3: [ipv4('100.106.216.59'), ipv4('100.64.0.12'), ipv4('100.127.255.254')],
        utun9: [ipv4('100.128.0.1')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'lan', url: 'http://100.128.0.1:8787' },
      { kind: 'tailnet', url: 'http://100.106.216.59:8787' },
      { kind: 'tailnet', url: 'http://100.127.255.254:8787' },
      { kind: 'tailnet', url: 'http://100.64.0.12:8787' },
    ]);
  });

  it('includes matching HTTPS tailscale serve routes for this port and ignores unrelated entries', () => {
    const serveJson = JSON.stringify({
      TCP: {
        '10000': { HTTPS: true },
        '443': { HTTPS: true },
        '8000': { HTTPS: true },
        '8443': { HTTPS: true },
      },
      Web: {
        'gcloud-devbox.tailac09a9.ts.net:10000': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
        },
        'gcloud-devbox.tailac09a9.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8790' } },
        },
        'gcloud-devbox.tailac09a9.ts.net:8000': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8000' } },
        },
        'gcloud-devbox.tailac09a9.ts.net:8443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:5174' } },
        },
      },
      AllowFunnel: {
        'gcloud-devbox.tailac09a9.ts.net:443': true,
      },
    });
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        en0: [ipv4('10.140.0.3')],
        utun3: [ipv4('100.106.216.59')],
      },
      tailscaleServeJson: serveJson,
    });
    expect(res.routes).toEqual([
      { kind: 'tailnet', url: 'https://gcloud-devbox.tailac09a9.ts.net:10000' },
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'tailnet', url: 'http://100.106.216.59:8787' },
    ]);
  });

  it('matches localhost proxies on loopback binds, normalizes port 443, and ignores HTTP-only or subpath entries', () => {
    const serveJson = JSON.stringify({
      TCP: {
        '443': { HTTPS: true },
        '80': { HTTP: true },
        '9443': { HTTPS: true },
      },
      Web: {
        'my-host.tail123.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://localhost:8787' } },
        },
        'my-host.tail123.ts.net:80': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
        },
        'my-host.tail123.ts.net:9443': {
          Handlers: { '/other': { Proxy: 'http://127.0.0.1:8787' } },
        },
      },
    });
    const res = buildRemoteRoutes('env-1', {
      listenHost: '127.0.0.1',
      listenPort: 8787,
      interfaces: { lo0: [ipv4('127.0.0.1', true)] },
      tailscaleServeJson: serveJson,
    });
    expect(res.routes).toEqual([{ kind: 'tailnet', url: 'https://my-host.tail123.ts.net' }]);
  });

  it('keeps http routes cleanly when tailscale serve JSON is invalid or has no match', () => {
    const interfaces = { en0: [ipv4('10.140.0.3')] };
    expect(
      buildRemoteRoutes('env-1', {
        listenHost: '0.0.0.0',
        listenPort: 8787,
        interfaces,
        tailscaleServeJson: 'not-json{',
      }).routes,
    ).toEqual([{ kind: 'lan', url: 'http://10.140.0.3:8787' }]);

    expect(
      buildRemoteRoutes('env-1', {
        listenHost: '0.0.0.0',
        listenPort: 8787,
        interfaces,
        tailscaleServeJson: JSON.stringify({}),
      }).routes,
    ).toEqual([{ kind: 'lan', url: 'http://10.140.0.3:8787' }]);
  });
});

describe('createCachedTailscaleServeReader', () => {
  it('caches results within TTL and coalesces concurrent calls', async () => {
    let calls = 0;
    const reader = createCachedTailscaleServeReader(async () => {
      calls += 1;
      return '{"TCP":{},"Web":{}}';
    }, 10_000);
    const [a, b] = await Promise.all([reader(), reader()]);
    const c = await reader();
    expect(a).toBe('{"TCP":{},"Web":{}}');
    expect(b).toBe('{"TCP":{},"Web":{}}');
    expect(c).toBe('{"TCP":{},"Web":{}}');
    expect(calls).toBe(1);
  });

  it('swallows reader errors and returns null', async () => {
    const reader = createCachedTailscaleServeReader(async () => {
      throw new Error('enoent');
    }, 10_000);
    expect(await reader()).toBeNull();
  });
});
