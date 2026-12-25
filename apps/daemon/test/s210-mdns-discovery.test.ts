import { CAIRN_MDNS_FQDN_TYPE } from '@cairn/shared';
import { isMdnsEnabled } from '@cairn/shared/mdns-enabled';
import { describe, expect, it, vi } from 'vitest';
import {
  browseLanCairnHosts,
  type DiscoveredLanHost,
  mergeLanAndTailscaleHosts,
  parseMdnsService,
} from '../src/mdns-discovery.js';

describe('daemon mDNS LAN discovery & Tailscale deduplication (s210)', () => {
  it('parses _cairn._tcp.local. service records with case-insensitive TXT keys', () => {
    expect(CAIRN_MDNS_FQDN_TYPE).toBe('_cairn._tcp.local.');
    const host = parseMdnsService({
      name: 'Cairn (tw-dev)',
      host: 'tw-dev.local.',
      port: 8787,
      addresses: ['127.0.0.1', '192.168.10.12'],
      txt: {
        version: '0.14.0',
        hostname: 'tw-dev',
        instanceid: 'env-tw-dev',
        port: '8787',
      },
    });

    expect(host).toEqual({
      instanceId: 'env-tw-dev',
      hostName: 'tw-dev',
      address: '192.168.10.12',
      port: 8787,
      url: 'http://192.168.10.12:8787',
      version: '0.14.0',
      source: 'lan',
    });
  });

  it('deduplicates LAN and Tailscale hosts by instanceId so the same host never appears twice', () => {
    const lanHosts: DiscoveredLanHost[] = [
      {
        instanceId: 'env-shared',
        hostName: 'studio-mini',
        address: '192.168.1.30',
        port: 8787,
        url: 'http://192.168.1.30:8787',
        version: '1.2.0',
        source: 'lan',
      },
      {
        instanceId: 'env-shared',
        hostName: 'studio-mini',
        address: '192.168.1.31',
        port: 8787,
        url: 'http://192.168.1.31:8787',
        version: '1.2.0',
        source: 'lan',
      },
      {
        instanceId: 'env-lan-only',
        hostName: 'office-linux',
        address: '192.168.1.40',
        port: 8787,
        url: 'http://192.168.1.40:8787',
        version: '1.2.0',
        source: 'lan',
      },
    ];

    const tailscaleHosts = [
      {
        instanceId: 'env-shared',
        hostName: 'studio-mini',
        url: 'https://studio-mini.tail4c2a.ts.net',
      },
      {
        instanceId: 'env-shared',
        hostName: 'studio-mini-dup',
        url: 'https://studio-mini-dup.tail4c2a.ts.net',
      },
      {
        instanceId: 'env-ts-only',
        hostName: 'cloud-devbox',
        url: 'https://cloud-devbox.tail4c2a.ts.net',
      },
    ];

    const merged = mergeLanAndTailscaleHosts(lanHosts, tailscaleHosts);
    expect(merged).toHaveLength(3);
    expect(merged.map((m) => m.instanceId)).toEqual(['env-shared', 'env-ts-only', 'env-lan-only']);

    const shared = merged[0]!;
    expect(shared.url).toBe('https://studio-mini.tail4c2a.ts.net');
    expect(shared.lanUrl).toBe('http://192.168.1.30:8787');
    expect(shared.transports).toEqual(['tailscale', 'lan']);
    expect(shared.version).toBe('1.2.0');
  });

  it('never surfaces loopback, unspecified, or Fake-IP TUN addresses as LAN hosts', async () => {
    const hosts = await browseLanCairnHosts({
      timeoutMs: 100,
      env: {},
      createBonjour: () => ({
        find: (_opts, onUp) => {
          onUp?.({
            name: 'Cairn (ghost)',
            host: 'localhost.',
            port: 8787,
            addresses: ['198.18.0.1', '127.0.0.1', '0.0.0.0', '::1', '::ffff:198.19.0.4'],
            referer: { address: '198.18.0.1' },
            txt: { instanceId: 'env-ghost', hostName: 'ghost' },
          } as never);
          onUp?.({
            name: 'Cairn (clash-peer)',
            host: 'peer.local.',
            port: 8787,
            addresses: ['198.18.0.1', '192.168.1.60'],
            txt: { instanceId: 'env-peer', hostName: 'peer' },
          } as never);
          return { stop: vi.fn() } as never;
        },
        destroy: vi.fn(),
      }),
    });

    expect(hosts.map((host) => [host.instanceId, host.url])).toEqual([
      ['env-peer', 'http://192.168.1.60:8787'],
    ]);
  });

  it('respects CAIRN_MDNS=0 and deduplicates live browse callbacks by instanceId', async () => {
    expect(isMdnsEnabled({ CAIRN_MDNS: '0' })).toBe(false);
    const disabled = await browseLanCairnHosts({
      env: { CAIRN_MDNS: '0' },
      createBonjour: () => {
        throw new Error('should not be called when disabled');
      },
    });
    expect(disabled).toEqual([]);

    const stop = vi.fn();
    const destroy = vi.fn();
    const hosts = await browseLanCairnHosts({
      timeoutMs: 120,
      env: {},
      createBonjour: () => ({
        find: (_opts, onUp) => {
          onUp?.({
            name: 'Invalid',
            host: '',
            port: 0,
            addresses: [],
            txt: {},
          } as never);
          onUp?.({
            name: 'Cairn (mini)',
            host: 'mini.local.',
            port: 8787,
            addresses: ['192.168.1.50'],
            txt: { instanceId: 'env-mini', hostName: 'mini', version: '1.0.0', port: '8787' },
          } as never);
          onUp?.({
            name: 'Cairn (mini)',
            host: 'mini.local.',
            port: 8787,
            addresses: ['192.168.1.51'],
            txt: { instanceId: 'env-mini', hostName: 'mini', version: '1.0.0', port: '8787' },
          } as never);
          return { stop } as never;
        },
        destroy,
      }),
    });

    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.instanceId).toBe('env-mini');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
