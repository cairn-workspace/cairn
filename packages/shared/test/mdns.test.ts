import { describe, expect, test } from 'vitest';
import { parseDiscoveredLanHost } from '../src/mdns.js';

describe('parseDiscoveredLanHost', () => {
  test('parses IPv4 service and case-insensitive TXT metadata', () => {
    const parsed = parseDiscoveredLanHost({
      name: 'Cairn Studio',
      host: 'studio.local.',
      port: 8787,
      addresses: ['127.0.0.1', '192.168.1.42'],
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
});
