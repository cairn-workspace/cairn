import { describe, expect, test } from 'vitest';
import {
  deduplicateLanHosts,
  isMdnsGhostAddress,
  parseDiscoveredLanHost,
} from '../src/tools/mdns.js';

describe('isMdnsGhostAddress', () => {
  test.each([
    '127.0.0.1',
    '127.255.255.254',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'localhost',
    '0.0.0.0',
    '0.1.2.3',
    '::',
    '[::]',
    '0:0:0:0:0:0:0:0',
    '198.18.0.1',
    '198.18.255.255',
    '198.19.0.0',
    '198.19.255.254',
    '::ffff:198.18.0.1',
    '::ffff:c612:1',
    '[::ffff:198.19.1.1]',
    ' 198.18.0.9 ',
    '',
  ])('treats %j as a ghost address', (address) => {
    expect(isMdnsGhostAddress(address)).toBe(true);
  });

  test.each([
    '192.168.1.42',
    '10.0.0.5',
    '172.16.3.4',
    '198.17.255.255',
    '198.20.0.1',
    '1.0.0.1',
    '100.64.0.20',
    'fe80::2',
    'fd7a:115c:a1e0::3b3a:953f',
    '::ffff:192.168.1.42',
    '::2',
    'studio.local',
  ])('keeps %j as a LAN-routable address', (address) => {
    expect(isMdnsGhostAddress(address)).toBe(false);
  });
});

describe('parseDiscoveredLanHost', () => {
  test('parses IPv4 service and case-insensitive TXT metadata', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'Cairn Studio',
      host: 'studio.local.',
      port: 8787,
      addresses: ['127.0.0.1', 'fe80::2', '192.168.1.42'],
      txt: { hostname: 'studio-mac', instanceId: 'inst-1', version: '1.2.3' },
    });
    expect(parsed).toEqual({
      instanceId: 'inst-1',
      hostName: 'studio-mac',
      address: '192.168.1.42',
      port: 8787,
      url: 'http://192.168.1.42:8787',
      version: '1.2.3',
      source: 'lan',
    });
  });

  test('falls back to TXT port, referer address, and bracketed IPv6', () => {
    const fromReferer = parseDiscoveredLanHost({
      name: 'Fallback',
      host: 'mini.local.',
      port: 0,
      addresses: [],
      referer: { address: 'fe80::1' },
      txt: { port: '9000' },
    });
    expect(fromReferer).toEqual({
      instanceId: 'mini:9000',
      hostName: 'mini',
      address: 'fe80::1',
      port: 9000,
      url: 'http://[fe80::1]:9000',
      version: null,
      source: 'lan',
    });
  });

  test('rejects invalid ports and missing addresses', () => {
    expect(parseDiscoveredLanHost({ name: 'bad', port: 0, addresses: ['192.168.1.2'] })).toBeNull();
    expect(
      parseDiscoveredLanHost({ name: 'bad', port: 70000, addresses: ['192.168.1.2'] }),
    ).toBeNull();
    expect(parseDiscoveredLanHost({ name: 'bad', port: 8787, addresses: [] })).toBeNull();
  });

  test('falls back to non-loopback IPv6 in addresses when no IPv4 or referer is present', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'IPv6 Peer',
      port: 8787,
      addresses: ['::1', 'fe80::2'],
      txt: { hostname: 'ipv6-peer', instanceId: 'inst-v6' },
    });
    expect(parsed).toEqual({
      instanceId: 'inst-v6',
      hostName: 'ipv6-peer',
      address: 'fe80::2',
      port: 8787,
      url: 'http://[fe80::2]:8787',
      version: null,
      source: 'lan',
    });
  });

  test.each([
    { addresses: ['127.0.0.1'], host: 'localhost.' },
    { addresses: ['::1'], host: 'localhost.' },
    { addresses: ['[::1]'], host: 'localhost.' },
    { addresses: ['::ffff:127.0.0.1'], host: 'localhost.' },
    { addresses: [], referer: { address: '::1' }, host: 'localhost.' },
    { addresses: [], host: 'localhost.' },
  ])('rejects loopback-only mDNS announcements ($addresses)', (input) => {
    expect(
      parseDiscoveredLanHost({
        name: 'Loopback Ghost',
        port: 8787,
        ...input,
        txt: { instanceId: 'ghost-1', hostName: 'tw-dev', version: '0.1.0' },
      }),
    ).toBeNull();
  });

  test('prefers a LAN IPv4 over a Fake-IP TUN address listed first', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'Clash Peer',
      host: 'peer.local.',
      port: 8787,
      addresses: ['198.18.0.1', '0.0.0.0', '192.168.1.42'],
      txt: { instanceId: 'inst-clash', hostName: 'peer' },
    });
    expect(parsed?.address).toBe('192.168.1.42');
    expect(parsed?.url).toBe('http://192.168.1.42:8787');
  });

  test('skips Fake-IP addresses on every fallback path', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'Clash Peer',
      host: 'peer.local.',
      port: 8787,
      addresses: ['198.19.0.2', '::ffff:198.18.0.3', 'fe80::9'],
      referer: { address: '198.18.0.1' },
      txt: { instanceId: 'inst-clash-v6' },
    });
    expect(parsed?.address).toBe('fe80::9');
  });

  test.each([
    { addresses: ['198.18.0.1'] },
    { addresses: ['198.19.255.254'], host: '198.18.0.9.' },
    { addresses: ['::ffff:198.18.0.1'], host: '0.0.0.0' },
    { addresses: ['0.0.0.0', '::'], host: '::' },
    { addresses: [], referer: { address: '198.18.0.7' }, host: '198.19.0.1' },
    { addresses: [], referer: { address: '0.0.0.0' }, host: '[::]' },
  ])('rejects Fake-IP or unspecified-only mDNS announcements ($addresses)', (input) => {
    expect(
      parseDiscoveredLanHost({
        name: 'Loopback Ghost',
        port: 8787,
        ...input,
        txt: { instanceId: 'ghost-1', hostName: 'tw-dev', version: '0.1.0' },
      }),
    ).toBeNull();
  });
});

describe('LAN discovery query & host normalization (#6064)', () => {
  test('serializes /host/discover-lan query parameters cleanly', async () => {
    const mdns = await import('../src/tools/mdns.js');
    expect(mdns.buildDiscoverLanPath()).toBe('/host/discover-lan');
    expect(
      mdns.buildDiscoverLanPath({
        timeoutMs: 2500,
        refresh: true,
        excludeInstanceIds: ['self-1', '  ', 'self-2'],
      }),
    ).toBe(
      '/host/discover-lan?timeoutMs=2500&refresh=1&excludeInstanceId=self-1&excludeInstanceId=self-2',
    );
  });

  test('normalizes trailing slashes, filters malformed entries, and deduplicates LAN hosts', async () => {
    const mdns = await import('../src/tools/mdns.js');
    const normalized = mdns.normalizeDiscoveredLanHosts([
      {
        instanceId: 'inst-1',
        hostName: 'Mac Studio',
        address: '192.168.1.20',
        port: 8787,
        url: 'http://192.168.1.20:8787/',
        version: '0.1.9160',
        source: 'lan',
      },
      {
        instanceId: 'inst-1-dup',
        hostName: 'Mac Studio Dup',
        address: '192.168.1.20',
        port: 8787,
        url: 'http://192.168.1.20:8787',
        version: '0.1.9160',
        source: 'lan',
      },
      {
        instanceId: '',
        hostName: 'Malformed',
        address: '192.168.1.21',
        port: 8787,
        url: '',
        version: null,
        source: 'lan',
      },
      {
        instanceId: 'inst-2',
        hostName: 'Mac mini',
        address: '192.168.1.25',
        port: 8787,
        url: 'http://192.168.1.25:8787',
        version: null,
        source: 'lan',
      },
    ]);
    expect(normalized.map((h) => [h.instanceId, h.url])).toEqual([
      ['inst-1', 'http://192.168.1.20:8787'],
      ['inst-2', 'http://192.168.1.25:8787'],
    ]);
  });
});

describe('deduplicateLanHosts and unmatched bracket guard', () => {
  test('does not strip unmatched brackets when checking ghost addresses', () => {
    expect(isMdnsGhostAddress('[::1')).toBe(false);
    expect(isMdnsGhostAddress('::1]')).toBe(false);
  });

  test('filters empty or excluded ids and prefers IPv4 over IPv6 while preserving first-seen order', () => {
    const mk = (instanceId: string, address: string) => ({
      instanceId,
      hostName: instanceId || 'empty',
      address,
      port: 8787,
      url: `http://${address}:8787`,
      version: null,
      source: 'lan' as const,
    });
    const result = deduplicateLanHosts(
      [
        mk('', '192.168.1.10'),
        mk('self-1', '192.168.1.11'),
        mk('excl-1', '192.168.1.12'),
        mk('peer-upgrade', 'fe80::1'),
        mk('peer-upgrade', '192.168.1.20'),
        mk('peer-keep-v4', '192.168.1.30'),
        mk('peer-keep-v4', 'fe80::2'),
        mk('peer-keep-v4', '192.168.1.31'),
        mk('peer-keep-v6', 'fe80::3'),
        mk('peer-keep-v6', 'fe80::4'),
      ],
      { selfInstanceId: 'self-1', excludeInstanceIds: ['excl-1'] },
    );
    expect(result.map((h) => [h.instanceId, h.address])).toEqual([
      ['peer-upgrade', '192.168.1.20'],
      ['peer-keep-v4', '192.168.1.30'],
      ['peer-keep-v6', 'fe80::3'],
    ]);
  });
});
