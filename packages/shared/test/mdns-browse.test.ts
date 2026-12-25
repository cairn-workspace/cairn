import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { browseLanHostsWithBonjour, probeLanHostReachable } from '../src/node/mdns-browse.js';

describe('shared mdns-browse helper', () => {
  it('returns empty immediately when mDNS is disabled', async () => {
    const createBonjour = vi.fn();
    const hosts = await browseLanHostsWithBonjour({
      defaultTimeoutMs: 100,
      env: { CAIRN_MDNS: '0' },
      defaultCreateBonjour: createBonjour,
    });
    expect(hosts).toEqual([]);
    expect(createBonjour).not.toHaveBeenCalled();
  });

  it('browses, deduplicates, excludes self, and cleans up bonjour handles', async () => {
    const stop = vi.fn();
    const destroy = vi.fn();
    const hosts = await browseLanHostsWithBonjour({
      defaultTimeoutMs: 100,
      timeoutMs: 100,
      selfInstanceId: 'self-1',
      env: {},
      defaultCreateBonjour: () => ({
        find: (_opts, onUp) => {
          onUp?.({
            name: 'Cairn (self)',
            host: 'self.local.',
            port: 8787,
            addresses: ['192.168.1.10'],
            txt: { instanceId: 'self-1', hostName: 'self', port: '8787' },
          });
          onUp?.({
            name: 'Cairn (peer)',
            host: 'peer.local.',
            port: 8787,
            addresses: ['192.168.1.20'],
            txt: { instanceId: 'peer-1', hostName: 'peer', port: '8787' },
          });
          return { stop };
        },
        destroy,
      }),
      probeReachable: null,
    });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.instanceId).toBe('peer-1');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('probes live and closed local TCP ports', async () => {
    const srv = createServer();
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const livePort = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      expect(await probeLanHostReachable({ address: '127.0.0.1', port: livePort }, 300)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    expect(await probeLanHostReachable({ address: '127.0.0.1', port: livePort }, 300)).toBe(false);
  });
});
