import { describe, expect, it } from 'vitest';
import { isPrivateAddress } from '../src/node/private-address.js';

describe('isPrivateAddress', () => {
  it('classifies private, reserved, and adjacent public IPv4 addresses', () => {
    const privateV4 = [
      '0.0.0.0',
      '10.0.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.255',
      '192.0.2.1',
      '224.0.0.1',
      '255.255.255.255',
    ];
    for (const addr of privateV4) {
      expect(isPrivateAddress(addr), addr).toBe(true);
    }

    const publicV4 = [
      '1.1.1.1',
      '8.8.8.8',
      '169.253.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '192.167.1.1',
      '100.63.255.255',
      '100.128.0.1',
      '192.1.0.1',
      '223.255.255.255',
    ];
    for (const addr of publicV4) {
      expect(isPrivateAddress(addr), addr).toBe(false);
    }
  });

  it('classifies IPv6 loopback, mapped, NAT64, link-local, ULA, multicast, and public addresses', () => {
    const privateV6 = [
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:192.168.0.1',
      '::127.0.0.1',
      '64:ff9b::10.0.0.1',
      '64:ff9b::169.254.169.254',
      'fe80::1',
      'fe80::1%eth0',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
    ];
    for (const addr of privateV6) {
      expect(isPrivateAddress(addr), addr).toBe(true);
    }

    const publicV6 = [
      '2001:4860:4860::8888',
      '2606:4700:4700::1111',
      '2001:0db8:0000:0000:0000:0000:0000:0001',
      '::ffff:8.8.8.8',
      '::8.8.8.8',
      '::8.8.0.0',
      '64:ff9b::8.8.8.8',
    ];
    for (const addr of publicV6) {
      expect(isPrivateAddress(addr), addr).toBe(false);
    }
  });

  it('fails closed for non-IP hostnames and invalid strings', () => {
    for (const invalid of ['', 'localhost', 'example.com', '999.999.999.999', ':::1']) {
      expect(isPrivateAddress(invalid), invalid).toBe(true);
    }
  });
});
