import type { RemoteRoute } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import * as pairingOrigin from '../src/lib/pairing-origin.js';

const { isLoopbackOrigin, hostAddresses } = pairingOrigin;

const lan: RemoteRoute = { kind: 'lan', url: 'http://192.168.1.20:8787' };
const lanAlt: RemoteRoute = { kind: 'lan', url: 'http://10.0.0.5:8787' };
const docker: RemoteRoute = { kind: 'lan', url: 'http://172.17.0.2:8787' };
const tailnet: RemoteRoute = { kind: 'tailnet', url: 'https://box.tail1234.ts.net' };
const tailnetHttp: RemoteRoute = { kind: 'tailnet', url: 'http://100.106.216.59:8787' };
const origins = (routes: RemoteRoute[], page: string) =>
  hostAddresses(routes, page).map((candidate) => candidate.origin);

describe('pairing candidates', () => {
  test.each([
    'http://localhost:5173',
    'http://127.0.0.1:8787',
    'http://127.9.9.9:8787',
    'http://[::1]:8787',
    'http://app.localhost:8787',
    'http://0.0.0.0:8787',
    'not a url',
  ])('loopback page %s with no routes offers nothing', (page) => {
    expect(isLoopbackOrigin(page)).toBe(true);
    expect(origins([], page)).toEqual([]);
  });

  test('a loopback page pairs through the tailnet first, then the LAN', () => {
    expect(origins([lan, tailnetHttp], 'http://127.0.0.1:8787')).toEqual([tailnetHttp.url, lan.url]);
  });

  test('once an https address is known, the plain-http ones are left out', () => {
    expect(origins([lan, tailnet], 'http://127.0.0.1:8787')).toEqual([tailnet.url]);
    expect(origins([lan, tailnetHttp], 'https://box.tail1234.ts.net:10000')).toEqual([
      'https://box.tail1234.ts.net:10000',
    ]);
    expect(origins([tailnet], 'http://192.168.1.20:8787')).toEqual([tailnet.url]);
  });

  test('Docker: the published-port page origin beats the container-private bridge address', () => {
    expect(origins([docker], 'http://192.168.1.20:3000')).toEqual([
      'http://192.168.1.20:3000',
      docker.url,
    ]);
    expect(hostAddresses([docker], 'http://192.168.1.20:3000')[0]?.source).toBe('page');
  });

  test('Docker with a loopback page ranks the bridge address after real LAN addresses', () => {
    expect(origins([docker, lan], 'http://localhost:3000')).toEqual([lan.url, docker.url]);
  });

  test('reverse proxy: the proxied page origin is first and the only one when no routes exist', () => {
    expect(origins([], 'https://cairn.example.com')).toEqual(['https://cairn.example.com']);
  });

  test('LAN page: its own origin first, then the tailnet', () => {
    expect(origins([tailnetHttp], 'http://192.168.1.20:8787')).toEqual([
      'http://192.168.1.20:8787',
      tailnetHttp.url,
    ]);
  });

  test('tailnet page: no duplicate of the same origin', () => {
    expect(origins([tailnet], tailnet.url)).toEqual([tailnet.url]);
  });

  test('disambiguates duplicate route sources with their host while keeping unique sources concise', () => {
    const t = (key: string) => key;
    const single = hostAddresses([tailnetHttp, lan], 'http://127.0.0.1:8787');
    expect(single.map((c) => pairingOrigin.hostAddressLabel(single, c, t))).toEqual([
      'Tailscale',
      '局域网',
    ]);

    const multiLan = hostAddresses([tailnetHttp, lan, lanAlt], 'http://127.0.0.1:8787');
    expect(multiLan.map((c) => pairingOrigin.hostAddressLabel(multiLan, c, t))).toEqual([
      'Tailscale',
      '局域网 · 192.168.1.20:8787',
      '局域网 · 10.0.0.5:8787',
    ]);
  });
});
