import { isMdnsEnabled } from '@cairn/shared/mdns-enabled';
import { describe, expect, it, vi } from 'vitest';
import { browseLanCairnHosts } from '../src/inventory/mdns-discovery.js';

describe('daemon mDNS LAN discovery & Tailscale deduplication (s210)', () => {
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
