import { describe, expect, test, vi } from 'vitest';
import {
  CAIRN_MDNS_SERVICE_TYPE,
  createDefaultMdnsRunner,
  createMdnsDiscoveryCache,
  deduplicateDiscoveredLanHosts,
  isMdnsEnabled,
  parseAvahiBrowseOutput,
  parseDnsSdBrowseNames,
  parseDnsSdLookupOutput,
} from '../src/node/client-host/mdns.js';

describe('client-host mDNS discovery', () => {
  test('respects CAIRN_MDNS disable flags', () => {
    expect(isMdnsEnabled({ CAIRN_MDNS: '0' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'false' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'OFF' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: '1' })).toBe(true);
    expect(isMdnsEnabled({})).toBe(true);
  });

  test('parses avahi-browse output and filters ghost addresses', () => {
    const stdout = [
      '=;en0;IPv4;Cairn Studio;_cairn._tcp;local;studio-mini.local;192.168.1.42;8787;"instanceId=env-1" "hostName=studio-mini" "version=1.2.3"',
      '=;lo0;IPv4;Cairn Ghost;_cairn._tcp;local;localhost;127.0.0.1;8787;"instanceId=env-ghost" "hostName=ghost"',
      '=;utun0;IPv4;Cairn Fake;_cairn._tcp;local;fake.local;198.18.0.5;8787;"instanceId=env-fake" "hostName=fake"',
      '+;en0;IPv4;Cairn Pending;_cairn._tcp;local',
    ].join('\n');

    expect(parseAvahiBrowseOutput(stdout)).toEqual([
      {
        instanceId: 'env-1',
        hostName: 'studio-mini',
        address: '192.168.1.42',
        port: 8787,
        url: 'http://192.168.1.42:8787',
        version: '1.2.3',
        source: 'lan',
      },
    ]);
  });

  test('parses dns-sd lookup output with TXT fields and IPv6 bracket formatting', () => {
    const stdout = [
      'Lookup Cairn._cairn._tcp.local',
      ' 0:00:01.100  Cairn._cairn._tcp.local. can be reached at mac-studio.local.:8787 (interface 5)',
      ' instanceId=env-mac hostName=mac-studio version=0.9.9',
    ].join('\n');

    expect(parseDnsSdLookupOutput(stdout, ['127.0.0.1', 'fe80::9'])).toEqual([
      {
        instanceId: 'env-mac',
        hostName: 'mac-studio',
        address: 'fe80::9',
        port: 8787,
        url: 'http://[fe80::9]:8787',
        version: '0.9.9',
        source: 'lan',
      },
    ]);
  });

  test('deduplicates by instanceId and excludes known instance IDs', () => {
    const hosts = deduplicateDiscoveredLanHosts(
      [
        {
          instanceId: 'env-1',
          hostName: 'a',
          address: '192.168.1.10',
          port: 8787,
          url: 'http://192.168.1.10:8787',
          version: '1.0.0',
          source: 'lan',
        },
        {
          instanceId: 'env-1',
          hostName: 'a-dup',
          address: '192.168.1.11',
          port: 8787,
          url: 'http://192.168.1.11:8787',
          version: '1.0.0',
          source: 'lan',
        },
        {
          instanceId: 'env-2',
          hostName: 'b',
          address: '192.168.1.20',
          port: 8787,
          url: 'http://192.168.1.20:8787',
          version: '1.0.0',
          source: 'lan',
        },
      ],
      new Set(['env-1']),
    );
    expect(hosts.map((h) => h.instanceId)).toEqual(['env-2']);
  });

  test('caches discovered hosts, refreshes TTL, and expires stale entries', async () => {
    let clock = 10_000;
    const run = vi
      .fn()
      .mockResolvedValueOnce(
        '=;eth0;IPv4;Cairn A;_cairn._tcp;local;a.local;192.168.1.10;8787;"instanceId=env-a" "hostName=host-a" "version=1.0.0"\n' +
          '=;eth0;IPv4;Cairn A Dup;_cairn._tcp;local;a.local;192.168.1.11;8787;"instanceId=env-a" "hostName=host-a"\n',
      )
      .mockResolvedValueOnce(
        '=;eth0;IPv4;Cairn B;_cairn._tcp;local;b.local;192.168.1.20;8787;"instanceId=env-b" "hostName=host-b"\n',
      );

    const cache = createMdnsDiscoveryCache({
      platform: 'linux',
      ttlMs: 5_000,
      now: () => clock,
      runner: { run },
      env: {},
    });

    const first = await cache.discover(800);
    expect(run).toHaveBeenCalledWith('avahi-browse', ['-rtpk', CAIRN_MDNS_SERVICE_TYPE], 800);
    expect(first.map((h) => h.instanceId)).toEqual(['env-a']);

    clock += 3_000;
    const second = await cache.discover(800);
    expect(second.map((h) => h.instanceId)).toEqual(['env-a', 'env-b']);

    clock += 2_500;
    expect(cache.prune()).toBe(1);
    expect(cache.list().map((h) => h.instanceId)).toEqual(['env-b']);

    clock += 3_000;
    expect(cache.list()).toEqual([]);
  });

  test('returns empty list without running commands when CAIRN_MDNS=0', async () => {
    const run = vi.fn();
    const cache = createMdnsDiscoveryCache({
      platform: 'linux',
      runner: { run },
      env: { CAIRN_MDNS: '0' },
    });
    expect(await cache.discover(500)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  test('parses dns-sd browse names linearly and ignores malformed lines', () => {
    const stdout = [
      'short line',
      '12:00:00.000  Rmv        2   4 local.               _cairn._tcp.         Gone',
      '12:00:00.000  Add        x   4 local.               _cairn._tcp.         BadFlags',
      '12:00:00.000  Add        2   4 local.               _other._tcp.         WrongSvc',
      '12:00:00.000  Add        2   4 local.               _cairn._tcp.         MacMini Studio',
      '12:00:00.000  Add        2   4 local.               _cairn._tcp          MacMini Studio',
      '12:00:00.000  Add        2   4 local.               _cairn._tcp.         ',
    ].join('\n');
    expect(parseDnsSdBrowseNames(stdout)).toEqual(['MacMini Studio']);
    const badLookup = [
      'no marker here',
      'onlyone can be reached at mac.local:8787',
      ' 0:00:01  Cairn._cairn._tcp.local. can be reached at nocolon',
      ' 0:00:01  Cairn._cairn._tcp.local. can be reached at mac.local:abc',
    ].join('\n');
    expect(parseDnsSdLookupOutput(badLookup)).toEqual([]);
  });

  test('does not treat an adjacent can-be-reached-at line with = as TXT records', () => {
    const stdout = [
      ' 0:00:01  Alpha._cairn._tcp.local. can be reached at alpha.local.:8787 (interface 4)',
      ' 0:00:01  instanceId=WRONG._cairn._tcp.local. can be reached at beta.local.:8788 (interface 4)',
    ].join('\n');
    const hosts = parseDnsSdLookupOutput(stdout);
    expect(hosts).toHaveLength(2);
    expect(hosts[0]).toMatchObject({
      instanceId: 'alpha:8787',
      port: 8787,
    });
    expect(hosts[1]).toMatchObject({
      instanceId: 'beta:8788',
      port: 8788,
    });
  });

  test('prunes cache entries at the exact expiresAt === now boundary', async () => {
    let clock = 1_000;
    const avahiLine = [
      '=',
      'eth0',
      'IPv4',
      'ExactHost',
      CAIRN_MDNS_SERVICE_TYPE,
      'local',
      'exact.local',
      '192.168.1.44',
      '8787',
      '"instanceId=exact-1" "name=Exact"',
    ].join(';');
    const cache = createMdnsDiscoveryCache({
      platform: 'linux',
      ttlMs: 5_000,
      now: () => clock,
      env: {},
      runner: { run: vi.fn().mockResolvedValue(avahiLine) },
    });
    await cache.discover(500);
    expect(cache.list()).toHaveLength(1);
    clock = 5_999;
    expect(cache.list()).toHaveLength(1);
    clock = 6_000;
    expect(cache.list()).toEqual([]);
  });

  test('createDefaultMdnsRunner captures child stdout and resolves cleanly', async () => {
    const runner = createDefaultMdnsRunner();
    const out = await runner.run(
      process.execPath,
      ['-e', "process.stdout.write('mdns-ok')"],
      2_000,
    );
    expect(out).toBe('mdns-ok');
  });
});
