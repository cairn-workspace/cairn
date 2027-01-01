import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  buildRemoteRoutes,
  buildRunnerFallbackUrls,
  createCachedTailscaleBinaryProbeReader,
  createCachedTailscaleServeReader,
  pickPreferredPairingOrigin,
  TAILSCALE_BINARY_PROBE_CACHE_TTL_MS,
  TAILSCALE_SERVE_CACHE_TTL_MS,
  type TailscaleBinaryProbe,
} from '../src/lib/remote-routes.js';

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
  it('excludes Parallels and VirtualBox hypervisor subnets and virtual bridge interfaces', () => {
    const res = buildRemoteRoutes('env-1', {
      listenHost: '0.0.0.0',
      listenPort: 8787,
      interfaces: {
        en0: [ipv4('192.168.1.5')],
        vnic0: [ipv4('10.211.55.2')],
        vnic1: [ipv4('10.37.129.2')],
        en5: [ipv4('10.211.55.9'), ipv4('10.37.129.9')],
        bridge100: [ipv4('192.168.64.1')],
        vmnet8: [ipv4('172.16.42.1')],
        vboxnet0: [ipv4('192.168.56.1')],
        virbr0: [ipv4('192.168.122.1')],
        'br-a1b2c3d4': [ipv4('172.18.0.1')],
        utun4: [ipv4('100.64.0.10')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
      { kind: 'lan', url: 'http://192.168.1.5:8787' },
    ]);
  });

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
        utun3: [ipv4('100.64.0.10'), ipv4('100.64.0.12'), ipv4('100.127.255.254')],
        utun9: [ipv4('100.128.0.1')],
      },
    });
    expect(res.routes).toEqual([
      { kind: 'tailnet', url: 'http://100.127.255.254:8787' },
      { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
      { kind: 'tailnet', url: 'http://100.64.0.12:8787' },
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
      { kind: 'lan', url: 'http://100.128.0.1:8787' },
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
        utun3: [ipv4('100.64.0.10')],
      },
      tailscaleServeJson: serveJson,
    });
    expect(res.routes).toEqual([
      { kind: 'tailnet', url: 'https://gcloud-devbox.tailac09a9.ts.net:10000' },
      { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
      { kind: 'lan', url: 'http://10.140.0.3:8787' },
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

  it('defaults to 15s TTL and supports injectable clock', async () => {
    expect(TAILSCALE_SERVE_CACHE_TTL_MS).toBe(15_000);
    let currentNow = 100_000;
    let calls = 0;
    const reader = createCachedTailscaleServeReader(
      async () => {
        calls += 1;
        return `{"run":${calls}}`;
      },
      { now: () => currentNow },
    );

    expect(await reader()).toBe('{"run":1}');
    currentNow += 12_000;
    expect(await reader()).toBe('{"run":1}');
    expect(calls).toBe(1);

    currentNow += 3_000;
    expect(await reader()).toBe('{"run":2}');
    expect(calls).toBe(2);
  });

  it('invalidates cached state and prevents stale in-flight completion from clobbering newer reads', async () => {
    const currentNow = 200_000;
    let calls = 0;
    let resolveFirst!: (value: string | null) => void;
    let resolveSecond!: (value: string | null) => void;
    const firstPromise = new Promise<string | null>((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise<string | null>((resolve) => {
      resolveSecond = resolve;
    });
    const reader = createCachedTailscaleServeReader(
      () => {
        calls += 1;
        return calls === 1 ? firstPromise : secondPromise;
      },
      { now: () => currentNow },
    );

    const first = reader();
    await Promise.resolve();
    reader.invalidate();
    const second = reader();
    await Promise.resolve();

    resolveSecond('{"fresh":true}');
    expect(await second).toBe('{"fresh":true}');

    resolveFirst('{"stale":true}');
    expect(await first).toBe('{"stale":true}');

    expect(await reader()).toBe('{"fresh":true}');
    expect(calls).toBe(2);
  });
});

describe('createCachedTailscaleBinaryProbeReader', () => {
  it('caches within default 15s TTL, coalesces concurrent probes, and refreshes on expiry', async () => {
    expect(TAILSCALE_BINARY_PROBE_CACHE_TTL_MS).toBe(15_000);
    let currentNow = 500_000;
    let calls = 0;
    const probe = createCachedTailscaleBinaryProbeReader(
      async () => {
        calls += 1;
        return { installed: true, connected: calls >= 2 };
      },
      { now: () => currentNow },
    );

    const [a, b] = await Promise.all([probe(), probe()]);
    expect(a).toEqual({ installed: true, connected: false });
    expect(b).toEqual({ installed: true, connected: false });
    expect(calls).toBe(1);

    currentNow += 12_000;
    expect(await probe()).toEqual({ installed: true, connected: false });
    expect(calls).toBe(1);

    currentNow += 3_000;
    expect(await probe()).toEqual({ installed: true, connected: true });
    expect(calls).toBe(2);
  });

  it('swallows unexpected rejection and guards invalidation against stale in-flight probes', async () => {
    const failing = createCachedTailscaleBinaryProbeReader(async () => {
      throw new Error('spawn failed');
    });
    expect(await failing()).toEqual({ installed: false, connected: false });

    let calls = 0;
    let resolveFirst!: (value: TailscaleBinaryProbe) => void;
    let resolveSecond!: (value: TailscaleBinaryProbe) => void;
    const firstPromise = new Promise<TailscaleBinaryProbe>((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise<TailscaleBinaryProbe>((resolve) => {
      resolveSecond = resolve;
    });
    const raced = createCachedTailscaleBinaryProbeReader(() => {
      calls += 1;
      return calls === 1 ? firstPromise : secondPromise;
    });

    const first = raced();
    await Promise.resolve();
    raced.invalidate();
    const second = raced();
    await Promise.resolve();

    resolveSecond({ installed: true, connected: true });
    expect(await second).toEqual({ installed: true, connected: true });

    resolveFirst({ installed: false, connected: false });
    expect(await first).toEqual({ installed: false, connected: false });

    expect(await raced()).toEqual({ installed: true, connected: true });
    expect(calls).toBe(2);
  });
});

describe('pickPreferredPairingOrigin', () => {
  it('rejects empty, malformed, non-http(s), loopback, wildcard, and placeholder origins', () => {
    expect(pickPreferredPairingOrigin([], null)).toBeNull();
    expect(pickPreferredPairingOrigin([], '   ')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'not-a-url')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'ftp://10.0.0.5:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://127.0.0.1:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://localhost:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://[::1]:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://0.0.0.0:8787')).toBeNull();
    expect(pickPreferredPairingOrigin([], 'http://cairn.local:8787')).toBeNull();
    expect(
      pickPreferredPairingOrigin(
        [
          { kind: 'lan', url: 'http://127.0.0.1:8787' },
          { kind: 'lan', url: 'http://0.0.0.0:8787' },
          { kind: 'lan', url: 'http://cairn.local:8787' },
          { kind: 'tailnet', url: 'ws://100.64.0.10:8787' },
        ],
        'http://127.0.0.1:8787',
      ),
    ).toBeNull();
  });

  it('orders HTTPS caller > HTTPS tailnet > HTTPS lan > HTTP caller > HTTP tailnet > HTTP lan', () => {
    const routes = [
      { kind: 'lan' as const, url: 'http://192.168.1.20:8787/' },
      { kind: 'tailnet' as const, url: 'http://100.64.0.10:8787' },
      { kind: 'lan' as const, url: 'https://lan.example.com' },
      { kind: 'tailnet' as const, url: 'https://box.tail123.ts.net' },
    ];

    expect(pickPreferredPairingOrigin(routes, 'https://custom.example.com/path')).toBe(
      'https://custom.example.com',
    );
    expect(pickPreferredPairingOrigin(routes, 'http://127.0.0.1:8787')).toBe(
      'https://box.tail123.ts.net',
    );
    expect(
      pickPreferredPairingOrigin(
        routes.filter((r) => r.url !== 'https://box.tail123.ts.net'),
        'http://192.168.1.99:8787',
      ),
    ).toBe('https://lan.example.com');
    expect(
      pickPreferredPairingOrigin(
        [
          { kind: 'lan', url: 'http://192.168.1.20:8787' },
          { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        ],
        'http://192.168.1.99:8787',
      ),
    ).toBe('http://192.168.1.99:8787');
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
      pickPreferredPairingOrigin([{ kind: 'lan', url: 'http://192.168.1.20:8787' }], null),
    ).toBe('http://192.168.1.20:8787');
  });

  it('buildRunnerFallbackUrls ranks tailnet/lan https/http, excludes primary, filters invalid, and deduplicates', () => {
    const urls = buildRunnerFallbackUrls('https://primary.tail123.ts.net/', [
      { kind: 'lan', url: 'http://192.168.1.30:8787/' },
      { kind: 'lan', url: 'http://192.168.1.10:8787' },
      { kind: 'lan', url: 'https://lan-b.example.com' },
      { kind: 'lan', url: 'https://lan-a.example.com' },
      { kind: 'tailnet', url: 'http://100.64.0.20:8787' },
      { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
      { kind: 'tailnet', url: 'https://b.tail123.ts.net' },
      { kind: 'tailnet', url: 'https://a.tail123.ts.net' },
      { kind: 'tailnet', url: 'https://primary.tail123.ts.net' },
      { kind: 'tailnet', url: 'https://a.tail123.ts.net/' },
      { kind: 'lan', url: 'http://127.0.0.1:8787' },
      { kind: 'lan', url: 'not-a-url' },
    ]);
    expect(urls).toEqual([
      'https://a.tail123.ts.net',
      'https://b.tail123.ts.net',
      'http://100.64.0.10:8787',
      'http://100.64.0.20:8787',
      'https://lan-a.example.com',
      'https://lan-b.example.com',
      'http://192.168.1.10:8787',
      'http://192.168.1.30:8787',
    ]);
    expect(
      buildRunnerFallbackUrls('http://127.0.0.1:8787', [
        { kind: 'tailnet', url: 'http://100.64.0.10:8787' },
        { kind: 'lan', url: 'https://lan.example.com' },
      ]),
    ).toEqual(['http://100.64.0.10:8787', 'https://lan.example.com']);
  });
});
