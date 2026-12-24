import { describe, expect, it } from 'vitest';
import { isMdnsEnabled } from '../src/node/mdns-enabled.js';

describe('isMdnsEnabled', () => {
  it('defaults to enabled when CAIRN_MDNS is unset or empty', () => {
    expect(isMdnsEnabled({})).toBe(true);
    expect(isMdnsEnabled({ CAIRN_MDNS: '' })).toBe(true);
    expect(isMdnsEnabled({ CAIRN_MDNS: '   ' })).toBe(true);
  });

  it('disables mDNS for 0, false, and off case-insensitively with whitespace', () => {
    expect(isMdnsEnabled({ CAIRN_MDNS: '0' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'false' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'FALSE' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'off' })).toBe(false);
    expect(isMdnsEnabled({ CAIRN_MDNS: '  Off  ' })).toBe(false);
  });

  it('stays enabled for truthy or unrecognized values', () => {
    expect(isMdnsEnabled({ CAIRN_MDNS: '1' })).toBe(true);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'true' })).toBe(true);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'on' })).toBe(true);
    expect(isMdnsEnabled({ CAIRN_MDNS: 'yes' })).toBe(true);
  });
});
