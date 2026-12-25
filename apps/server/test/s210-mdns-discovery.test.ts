import { createServer } from 'node:net';
import { deduplicateLanHosts, parseDiscoveredLanHost } from '@cairn/shared';
import { probeLanHostReachable } from '@cairn/shared/mdns-browse';
import { describe, expect, it, vi } from 'vitest';
import {
  browseLanHosts,
  buildMdnsTxtRecord,
  CAIRN_MDNS_FQDN_TYPE,
  CAIRN_MDNS_PROTOCOL,
  CAIRN_MDNS_TYPE,
  createCachedLanHostsBrowser,
  type DiscoveredLanHost,
  isMdnsEnabled,
  LAN_HOSTS_CACHE_TTL_MS,
  startMdnsAdvertiser,
} from '../src/services/machines/mdns.js';

describe('server mDNS LAN discovery (s210)', () => {
  it('builds minimal public-only TXT metadata and strips tokens, secrets, and teamId', () => {
    const txt = buildMdnsTxtRecord({
      version: '0.12.3',
      hostName: 'tw-dev',
      instanceId: 'env-001',
      port: 8787,
      token: 'cairn_dev_secret',
      authToken: 'secret-token',
      secret: 'top-secret',
      teamId: 'team_private_123',
      password: 'hunter2',
    });

    expect(Object.keys(txt).sort()).toEqual(['hostName', 'instanceId', 'port', 'version']);
    expect(txt).toEqual({
      version: '0.12.3',
      hostName: 'tw-dev',
      instanceId: 'env-001',
      port: '8787',
    });
    expect('token' in txt).toBe(false);
    expect('authToken' in txt).toBe(false);
    expect('secret' in txt).toBe(false);
    expect('teamId' in txt).toBe(false);
    expect('password' in txt).toBe(false);
  });

  it('disables advertisement and browse cleanly when CAIRN_MDNS=0', async () => {
    const createBonjour = vi.fn();
    expect(isMdnsEnabled({ CAIRN_MDNS: '0' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'false' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: '1' })).toBe(true);
    expect(isMdnsEnabled({})).toBe(true);

    const handle = startMdnsAdvertiser({
      port: 8787,
      listenHost: '0.0.0.0',
      hostName: 'tw-dev',
      instanceId: 'env-disabled',
      version: '0.12.3',
      env: { CAIRN_MDNS: '0' },
      createBonjour,
    });
    expect(handle.active).toBe(false);
    expect(handle.serviceName).toBeNull();
    expect(handle.txt).toBeNull();
    await handle.stop();

    const browsed = await browseLanHosts({
      env: { CAIRN_MDNS: '0' },
      createBonjour,
    });
    expect(browsed).toEqual([]);
    expect(createBonjour).not.toHaveBeenCalled();
  });

  it('degrades gracefully when UDP 5353 is unavailable', async () => {
    const warn = vi.fn();
    const handle = startMdnsAdvertiser({
      port: 8787,
      listenHost: '0.0.0.0',
      hostName: 'tw-dev',
      instanceId: 'env-restricted',
      version: '0.12.3',
      env: {},
      logger: { info: vi.fn(), warn },
      createBonjour: () => {
        throw new Error('EACCES: bind 5353 denied');
      },
    });
    expect(handle.active).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(handle.stop()).resolves.toBeUndefined();

    const browsed = await browseLanHosts({
      env: {},
      createBonjour: () => {
        throw new Error('EACCES: bind 5353 denied');
      },
    });
    expect(browsed).toEqual([]);
  });

  it('advertises _cairn._tcp.local. with minimal TXT and stops cleanly', async () => {
    const publish = vi.fn().mockReturnValue({ on: vi.fn(), stop: vi.fn() });
    const unpublishAll = vi.fn((cb?: () => void) => cb?.());
    const destroy = vi.fn();
    const info = vi.fn();

    const handle = startMdnsAdvertiser({
      port: 8787,
      listenHost: '0.0.0.0',
      hostName: 'tw-dev',
      instanceId: 'env-abc12345',
      version: '1.2.3',
      env: {},
      logger: { info, warn: vi.fn() },
      createBonjour: () => ({
        publish,
        find: vi.fn() as never,
        unpublishAll,
        destroy,
      }),
    });

    expect(CAIRN_MDNS_FQDN_TYPE).toBe('_cairn._tcp.local.');
    expect(handle.active).toBe(true);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CAIRN_MDNS_TYPE,
        protocol: CAIRN_MDNS_PROTOCOL,
        port: 8787,
        txt: {
          version: '1.2.3',
          hostName: 'tw-dev',
          instanceId: 'env-abc12345',
          port: '8787',
        },
      }),
    );

    await handle.stop();
    expect(unpublishAll).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    '127.0.0.1',
    '127.0.0.2',
    '::1',
    '[::1]',
    'localhost',
    'LOCALHOST',
    'foo.localhost',
    '::ffff:127.0.0.1',
    ' 127.0.0.1 ',
  ])('skips mDNS advertisement when listenHost is loopback (%s)', async (listenHost) => {
    const createBonjour = vi.fn();
    const info = vi.fn();

    const handle = startMdnsAdvertiser({
      port: 8787,
      listenHost,
      hostName: 'tw-dev',
      instanceId: 'env-loopback',
      version: '1.2.3',
      env: {},
      logger: { info, warn: vi.fn() },
      createBonjour,
    });

    expect(handle.active).toBe(false);
    expect(handle.serviceName).toBeNull();
    expect(handle.txt).toBeNull();
    expect(createBonjour).not.toHaveBeenCalled();
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it('skips mDNS advertisement when boundAddress resolves to loopback', async () => {
    const createBonjour = vi.fn();

    const handle = startMdnsAdvertiser({
      port: 8787,
      listenHost: 'local-alias',
      boundAddress: '127.0.0.1',
      hostName: 'tw-dev',
      instanceId: 'env-loopback-bound',
      version: '1.2.3',
      env: {},
      createBonjour,
    });

    expect(handle.active).toBe(false);
    expect(handle.serviceName).toBeNull();
    expect(handle.txt).toBeNull();
    expect(createBonjour).not.toHaveBeenCalled();
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it.each([
    { listenHost: '198.18.0.1' },
    { listenHost: '198.19.255.254' },
    { listenHost: 'tun-alias', boundAddress: '198.18.0.1' },
    { listenHost: '::ffff:198.18.0.1' },
  ])(
    'skips mDNS advertisement when bound to a Fake-IP TUN address ($listenHost)',
    async (input) => {
      const createBonjour = vi.fn();

      const handle = startMdnsAdvertiser({
        port: 8787,
        ...input,
        hostName: 'tw-dev',
        instanceId: 'env-fake-ip',
        version: '1.2.3',
        env: {},
        createBonjour,
      });

      expect(handle.active).toBe(false);
      expect(createBonjour).not.toHaveBeenCalled();
    },
  );

  const interfaceRecords = [
    { name: '_cairn._tcp.local', type: 'PTR', data: 'Cairn._cairn._tcp.local' },
    { name: 'Cairn._cairn._tcp.local', type: 'SRV', data: { port: 8787, target: 'tw-dev' } },
    { name: 'Cairn._cairn._tcp.local', type: 'TXT', data: [] },
    { name: 'tw-dev', type: 'A', data: '127.0.0.1' },
    { name: 'tw-dev', type: 'A', data: '198.18.0.1' },
    { name: 'tw-dev', type: 'A', data: '0.0.0.0' },
    { name: 'tw-dev', type: 'A', data: '192.168.1.50' },
    { name: 'tw-dev', type: 'A', data: '10.0.0.12' },
    { name: 'tw-dev', type: 'AAAA', data: '::1' },
    { name: 'tw-dev', type: 'AAAA', data: '::ffff:198.18.0.2' },
    { name: 'tw-dev', type: 'AAAA', data: 'fe80::5' },
  ];

  it.each([
    {
      listenHost: '::',
      expected: ['192.168.1.50', '10.0.0.12', 'fe80::5'],
    },
    {
      listenHost: '0.0.0.0',
      expected: ['192.168.1.50', '10.0.0.12'],
    },
    {
      listenHost: '192.168.1.50',
      expected: ['192.168.1.50'],
    },
    {
      listenHost: 'lan-alias',
      boundAddress: '10.0.0.12',
      expected: ['10.0.0.12'],
    },
    {
      listenHost: 'lan-alias',
      expected: ['192.168.1.50', '10.0.0.12', 'fe80::5'],
    },
  ])(
    'advertises only reachable non-ghost interface addresses (listen $listenHost)',
    async ({ expected, ...input }) => {
      const published = {
        on: vi.fn(),
        stop: vi.fn(),
        records: () => interfaceRecords.map((record) => ({ ...record })),
      };

      const handle = startMdnsAdvertiser({
        port: 8787,
        ...input,
        hostName: 'tw-dev',
        instanceId: 'env-records',
        version: '1.2.3',
        env: {},
        createBonjour: () => ({
          publish: vi.fn().mockReturnValue(published),
          find: vi.fn() as never,
          unpublishAll: vi.fn((cb?: () => void) => cb?.()),
          destroy: vi.fn(),
        }),
      });

      expect(handle.active).toBe(true);
      const records = published.records();
      expect(records.filter((r) => r.type === 'A' || r.type === 'AAAA').map((r) => r.data)).toEqual(
        expected,
      );
      expect(records.filter((r) => r.type !== 'A' && r.type !== 'AAAA')).toHaveLength(3);
      await handle.stop();
    },
  );

  it.each([
    { listenHost: '0.0.0.0', boundAddress: '0.0.0.0' },
    { listenHost: '::', boundAddress: '::' },
    { listenHost: '192.168.1.50', boundAddress: '192.168.1.50' },
    { listenHost: '10.0.0.12', boundAddress: '10.0.0.12' },
  ])(
    'advertises mDNS normally when listenHost is non-loopback ($listenHost)',
    async ({ listenHost, boundAddress }) => {
      const publish = vi.fn().mockReturnValue({ on: vi.fn(), stop: vi.fn() });
      const unpublishAll = vi.fn((cb?: () => void) => cb?.());
      const destroy = vi.fn();
      const createBonjour = vi.fn(() => ({
        publish,
        find: vi.fn() as never,
        unpublishAll,
        destroy,
      }));

      const handle = startMdnsAdvertiser({
        port: 8787,
        listenHost,
        boundAddress,
        hostName: 'tw-dev',
        instanceId: 'env-lan-host',
        version: '1.2.3',
        env: {},
        createBonjour,
      });

      expect(handle.active).toBe(true);
      expect(createBonjour).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
      await handle.stop();
      expect(unpublishAll).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
    },
  );

  it('parses discovered LAN services and deduplicates by instanceId (excluding self and Tailscale peers)', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'Cairn (mac-mini-1234)',
      host: 'mac-mini.local.',
      port: 8787,
      addresses: ['127.0.0.1', '192.168.1.55'],
      txt: {
        version: '1.0.0',
        hostName: 'mac-mini',
        instanceId: 'env-mini',
        port: '8787',
      },
    });
    expect(parsed).toEqual({
      instanceId: 'env-mini',
      hostName: 'mac-mini',
      address: '192.168.1.55',
      port: 8787,
      url: 'http://192.168.1.55:8787',
      version: '1.0.0',
      source: 'lan',
    });

    const deduped = deduplicateLanHosts(
      [
        parsed!,
        { ...parsed!, address: '192.168.1.56', url: 'http://192.168.1.56:8787' },
        {
          instanceId: 'env-self',
          hostName: 'self-host',
          address: '192.168.1.10',
          port: 8787,
          url: 'http://192.168.1.10:8787',
          version: '1.0.0',
          source: 'lan',
        },
        {
          instanceId: 'env-tailscale',
          hostName: 'ts-host',
          address: '192.168.1.20',
          port: 8787,
          url: 'http://192.168.1.20:8787',
          version: '1.0.0',
          source: 'lan',
        },
      ],
      {
        selfInstanceId: 'env-self',
        excludeInstanceIds: ['env-tailscale'],
      },
    );

    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.instanceId).toBe('env-mini');
  });

  it('performs real bonjour-service advertise + browse lifecycle cleanly', async () => {
    const testId = `env-live-${Date.now()}`;
    const advertiser = startMdnsAdvertiser({
      port: 18787,
      listenHost: '0.0.0.0',
      hostName: 'cairn-test-host',
      instanceId: testId,
      version: '0.1.0-test',
      env: {},
    });
    try {
      const hosts = await browseLanHosts({ timeoutMs: 400, env: {} });
      expect(Array.isArray(hosts)).toBe(true);
      const match = hosts.find((h) => h.instanceId === testId);
      if (match) {
        expect(match.port).toBe(18787);
        expect(match.hostName).toBe('cairn-test-host');
        expect(match.version).toBe('0.1.0-test');
      }
    } finally {
      await advertiser.stop();
    }
  });

  it('filters out unreachable ECONNREFUSED ghost hosts while preserving reachable LAN hosts (s255)', async () => {
    const liveServer = createServer();
    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
    const livePort = (liveServer.address() as { port: number }).port;

    const deadServer = createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const deadPort = (deadServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    try {
      expect(await probeLanHostReachable({ address: '127.0.0.1', port: livePort }, 300)).toBe(true);
      expect(await probeLanHostReachable({ address: '127.0.0.1', port: deadPort }, 300)).toBe(
        false,
      );

      const hosts = await browseLanHosts({
        timeoutMs: 120,
        env: {},
        probeReachable: async (host) =>
          probeLanHostReachable({ address: '127.0.0.1', port: host.port }, 300),
        createBonjour: () => ({
          publish: vi.fn() as never,
          unpublishAll: vi.fn(),
          destroy: vi.fn(),
          find: (_opts, onUp) => {
            onUp?.({
              name: 'Cairn (ghost-dead)',
              host: 'tw-dev.local.',
              port: deadPort,
              addresses: ['10.140.0.3'],
              txt: {
                version: '0.1.2',
                hostName: 'tw-dev',
                instanceId: 'ghost-dead',
                port: String(deadPort),
              },
            } as never);
            onUp?.({
              name: 'Cairn (live-peer)',
              host: 'mac-mini.local.',
              port: livePort,
              addresses: ['192.168.1.55'],
              txt: {
                version: '0.1.2',
                hostName: 'mac-mini',
                instanceId: 'live-peer',
                port: String(livePort),
              },
            } as never);
            return { stop: vi.fn() } as never;
          },
        }),
      });

      expect(hosts).toHaveLength(1);
      expect(hosts[0]?.instanceId).toBe('live-peer');
      expect(hosts[0]?.port).toBe(livePort);
    } finally {
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
    }
  });

  it('treats hosts whose reachability probe rejects as unreachable (s255)', async () => {
    const hosts = await browseLanHosts({
      timeoutMs: 120,
      env: {},
      probeReachable: async () => {
        throw new Error('probe failed');
      },
      createBonjour: () => ({
        publish: vi.fn() as never,
        unpublishAll: vi.fn(),
        destroy: vi.fn(),
        find: (_opts, onUp) => {
          onUp?.({
            name: 'Cairn (probe-error)',
            host: 'tw-dev.local.',
            port: 8787,
            addresses: ['10.140.0.3'],
            txt: {
              version: '0.1.2',
              hostName: 'tw-dev',
              instanceId: 'probe-error',
              port: '8787',
            },
          } as never);
          return { stop: vi.fn() } as never;
        },
      }),
    });
    expect(hosts).toEqual([]);
  });
});

describe('createCachedLanHostsBrowser', () => {
  const sampleHost = (id: string): DiscoveredLanHost => ({
    hostName: `host-${id}`,
    address: '192.168.1.99',
    port: 8787,
    version: '0.1.0',
    instanceId: id,
    url: 'http://192.168.1.99:8787',
    source: 'lan',
  });

  it('caches within default 15s TTL, coalesces concurrent reads, returns cloned arrays, and keys by selfInstanceId', async () => {
    expect(LAN_HOSTS_CACHE_TTL_MS).toBe(15_000);
    let currentNow = 10_000;
    let calls = 0;
    const browser = createCachedLanHostsBrowser(
      async (opts) => {
        calls += 1;
        return [sampleHost(`${opts?.selfInstanceId ?? 'none'}-${calls}`)];
      },
      { now: () => currentNow },
    );

    const [a, b] = await Promise.all([
      browser({ selfInstanceId: 'env-a' }),
      browser({ selfInstanceId: 'env-a' }),
    ]);
    expect(calls).toBe(1);
    expect(a).toEqual([sampleHost('env-a-1')]);
    expect(b).toEqual([sampleHost('env-a-1')]);
    a.pop();
    expect(b).toEqual([sampleHost('env-a-1')]);

    currentNow += 12_000;
    expect(await browser({ selfInstanceId: 'env-a' })).toEqual([sampleHost('env-a-1')]);
    expect(calls).toBe(1);

    expect(await browser({ selfInstanceId: 'env-b' })).toEqual([sampleHost('env-b-2')]);
    expect(calls).toBe(2);

    currentNow += 3_000;
    expect(await browser({ selfInstanceId: 'env-a' })).toEqual([sampleHost('env-a-3')]);
    expect(calls).toBe(3);
  });

  it('invalidates cleanly without stale in-flight overwrites and does not cache rejections', async () => {
    let calls = 0;
    let resolveFirst!: (hosts: DiscoveredLanHost[]) => void;
    let resolveSecond!: (hosts: DiscoveredLanHost[]) => void;
    const firstPromise = new Promise<DiscoveredLanHost[]>((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise<DiscoveredLanHost[]>((resolve) => {
      resolveSecond = resolve;
    });
    const raced = createCachedLanHostsBrowser(() => {
      calls += 1;
      return calls === 1 ? firstPromise : secondPromise;
    });

    const first = raced({ selfInstanceId: 'env-race' });
    await Promise.resolve();
    raced.invalidate();
    const second = raced({ selfInstanceId: 'env-race' });
    await Promise.resolve();

    resolveSecond([sampleHost('fresh')]);
    expect(await second).toEqual([sampleHost('fresh')]);

    resolveFirst([sampleHost('stale')]);
    expect(await first).toEqual([sampleHost('stale')]);
    expect(await raced({ selfInstanceId: 'env-race' })).toEqual([sampleHost('fresh')]);
    expect(calls).toBe(2);

    let flakyCalls = 0;
    const flaky = createCachedLanHostsBrowser(async () => {
      flakyCalls += 1;
      if (flakyCalls === 1) {
        throw new Error('transient browse error');
      }
      return [sampleHost('recovered')];
    });
    await expect(flaky({ selfInstanceId: 'env-flaky' })).rejects.toThrow('transient browse error');
    expect(await flaky({ selfInstanceId: 'env-flaky' })).toEqual([sampleHost('recovered')]);
    expect(flakyCalls).toBe(2);
  });
});
