import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CAIRN_MDNS_FQDN_TYPE,
  CAIRN_MDNS_PROTOCOL,
  CAIRN_MDNS_TYPE,
  type DiscoveredLanHost,
  deduplicateLanHosts,
} from '@cairn/shared';
import { createMdnsDiscoveryCache } from '@cairn/shared/client-host';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { browseLanCairnHosts } from '../src/inventory/mdns-discovery.js';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import { startDesktopHostServer } from '../src/machine/desktop-host/service.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe('shared mDNS constants and deduplicateLanHosts', () => {
  test('exports canonical mDNS constants and prefers IPv4 over IPv6 per instanceId', () => {
    expect(CAIRN_MDNS_TYPE).toBe('cairn');
    expect(CAIRN_MDNS_PROTOCOL).toBe('tcp');
    expect(CAIRN_MDNS_FQDN_TYPE).toBe('_cairn._tcp.local.');

    const hosts: DiscoveredLanHost[] = [
      {
        instanceId: 'inst-1',
        hostName: 'studio',
        address: 'fe80::1',
        port: 8787,
        url: 'http://[fe80::1]:8787',
        version: '0.1.2',
        source: 'lan',
      },
      {
        instanceId: 'inst-1',
        hostName: 'studio',
        address: '192.168.1.42',
        port: 8787,
        url: 'http://192.168.1.42:8787',
        version: '0.1.2',
        source: 'lan',
      },
      {
        instanceId: 'inst-self',
        hostName: 'my-mac',
        address: '192.168.1.10',
        port: 8787,
        url: 'http://192.168.1.10:8787',
        version: '0.1.2',
        source: 'lan',
      },
    ];

    const deduped = deduplicateLanHosts(hosts, { selfInstanceId: 'inst-self' });
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.address).toBe('192.168.1.42');
  });
});

describe('client-host mDNS cache bonjour fallback, refresh, and reachability', () => {
  test('discovers LAN hosts via bonjourBrowse on win32 and drops stale entries on refresh', async () => {
    const hostA: DiscoveredLanHost = {
      instanceId: 'env-a',
      hostName: 'mini-a',
      address: '192.168.1.11',
      port: 8787,
      url: 'http://192.168.1.11:8787',
      version: '0.1.2',
      source: 'lan',
    };
    const hostB: DiscoveredLanHost = {
      instanceId: 'env-b',
      hostName: 'mini-b',
      address: '192.168.1.12',
      port: 8787,
      url: 'http://192.168.1.12:8787',
      version: '0.1.2',
      source: 'lan',
    };

    const bonjourBrowse = vi
      .fn<() => Promise<readonly DiscoveredLanHost[]>>()
      .mockResolvedValueOnce([hostA])
      .mockResolvedValueOnce([hostB]);

    const cache = createMdnsDiscoveryCache({
      platform: 'win32',
      env: {},
      bonjourBrowse,
      probeReachable: async (host) => host.instanceId !== 'env-dead',
    });

    const first = await cache.discover(200);
    expect(first.map((h) => h.instanceId)).toEqual(['env-a']);

    const refreshed = await cache.discover(200, { refresh: true });
    expect(refreshed.map((h) => h.instanceId)).toEqual(['env-b']);
  });

  test('filters unreachable hosts when probeReachable returns false', async () => {
    const reachable: DiscoveredLanHost = {
      instanceId: 'env-up',
      hostName: 'up-host',
      address: '192.168.1.20',
      port: 8787,
      url: 'http://192.168.1.20:8787',
      version: '0.1.2',
      source: 'lan',
    };
    const unreachable: DiscoveredLanHost = {
      instanceId: 'env-down',
      hostName: 'down-host',
      address: '192.168.1.21',
      port: 8787,
      url: 'http://192.168.1.21:8787',
      version: '0.1.2',
      source: 'lan',
    };
    const cache = createMdnsDiscoveryCache({
      platform: 'linux',
      env: {},
      runner: { run: async () => '' },
      bonjourBrowse: async () => [reachable, unreachable],
      probeReachable: async (host) => host.instanceId === 'env-up',
    });

    const found = await cache.discover(200);
    expect(found.map((h) => h.instanceId)).toEqual(['env-up']);
  });
});

describe('daemon browseLanCairnHosts and desktop-host /host/discover-lan', () => {
  test('browseLanCairnHosts deduplicates IPv4 over IPv6, filters selfInstanceId, and probes reachability', async () => {
    const fakeServiceV6 = {
      name: 'Cairn Studio',
      host: 'studio.local',
      port: 8787,
      addresses: ['fe80::10'],
      txt: { instanceId: 'env-1', hostName: 'studio', version: '0.1.2' },
    };
    const fakeServiceV4 = {
      name: 'Cairn Studio',
      host: 'studio.local',
      port: 8787,
      addresses: ['192.168.1.55'],
      txt: { instanceId: 'env-1', hostName: 'studio', version: '0.1.2' },
    };
    const fakeSelf = {
      name: 'Cairn Self',
      host: 'self.local',
      port: 8787,
      addresses: ['192.168.1.56'],
      txt: { instanceId: 'env-self', hostName: 'self', version: '0.1.2' },
    };

    const hosts = await browseLanCairnHosts({
      timeoutMs: 100,
      env: {},
      selfInstanceId: 'env-self',
      probeReachable: async (host) => host.address === '192.168.1.55',
      createBonjour: () => ({
        find: (_opts, onUp) => {
          onUp?.(fakeServiceV6);
          onUp?.(fakeServiceV4);
          onUp?.(fakeSelf);
          return { stop: () => undefined };
        },
        destroy: () => undefined,
      }),
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.instanceId).toBe('env-1');
    expect(hosts[0]?.address).toBe('192.168.1.55');
  });

  test('desktop-host GET /host/discover-lan passes refresh and excludeInstanceId cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-mdns-host-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const paths = resolveDesktopHostPaths({ env: { CAIRN_DESKTOP_DATA_DIR: dir } });
    const host = await startDesktopHostServer({
      paths,
      platform: 'win32',
      autoBoot: false,
      bonjourBrowse: async () => [
        {
          instanceId: 'lan-keep',
          hostName: 'mac-mini',
          address: '192.168.1.88',
          port: 8787,
          url: 'http://192.168.1.88:8787',
          version: '0.1.2',
          source: 'lan',
        },
        {
          instanceId: 'lan-self',
          hostName: 'this-mac',
          address: '192.168.1.89',
          port: 8787,
          url: 'http://192.168.1.89:8787',
          version: '0.1.2',
          source: 'lan',
        },
      ],
    });
    cleanups.push(() => host.close());

    const res = await fetch(
      `${host.url}/host/discover-lan?timeoutMs=150&refresh=1&excludeInstanceId=lan-self`,
      { headers: { authorization: `Bearer ${host.token}` } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hosts: DiscoveredLanHost[] };
    expect(body.hosts.map((h) => h.instanceId)).toEqual(['lan-keep']);
  });
});
