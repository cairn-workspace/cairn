import { describe, expect, it } from 'vitest';
import { normalizeOsVersion, parseWindowsMajorVersion } from '../src/tools/os-version.js';

describe('parseWindowsMajorVersion', () => {
  it('maps NT 10.0 build >= 22000 to Windows 11 and < 22000 to Windows 10', () => {
    expect(parseWindowsMajorVersion('10.0.19045')).toBe('10');
    expect(parseWindowsMajorVersion('10.0.19045.5131')).toBe('10');
    expect(parseWindowsMajorVersion('10.0.21999')).toBe('10');
    expect(parseWindowsMajorVersion('10.0.22000')).toBe('11');
    expect(parseWindowsMajorVersion('10.0.22631.4317')).toBe('11');
    expect(parseWindowsMajorVersion('10.0.26100')).toBe('11');
    expect(parseWindowsMajorVersion('10.0.26200')).toBe('11');
  });

  it('returns undefined when build number is absent or malformed', () => {
    expect(parseWindowsMajorVersion('')).toBeUndefined();
    expect(parseWindowsMajorVersion('10.0')).toBeUndefined();
    expect(parseWindowsMajorVersion('10.0.')).toBeUndefined();
    expect(parseWindowsMajorVersion('10.0.abc')).toBeUndefined();
    expect(parseWindowsMajorVersion('10.0.-1')).toBeUndefined();
    expect(parseWindowsMajorVersion('6.3.9600')).toBeUndefined();
  });
});

describe('normalizeOsVersion', () => {
  it('normalizes Windows 10 and Windows 11 kernel builds for windows and win32', () => {
    expect(normalizeOsVersion('windows', '10.0.19045')).toBe('10');
    expect(normalizeOsVersion('win32', '10.0.22000')).toBe('11');
    expect(normalizeOsVersion('Windows', '10.0.26200')).toBe('11');
    expect(normalizeOsVersion('windows', '10.0')).toBe('10.0');
    expect(normalizeOsVersion('windows', '11')).toBe('11');
    expect(normalizeOsVersion('windows', '0.0')).toBe('');
    expect(normalizeOsVersion('windows', '   ')).toBe('');
  });

  it('preserves non-Windows OS versions unchanged', () => {
    expect(normalizeOsVersion('macos', '15.4')).toBe('15.4');
    expect(normalizeOsVersion('darwin', '24.3.0')).toBe('24.3.0');
    expect(normalizeOsVersion('linux', '6.12.0')).toBe('6.12.0');
    expect(normalizeOsVersion('linux', '10.0.26200')).toBe('10.0.26200');
    expect(normalizeOsVersion('linux', '0.0')).toBe('');
  });
});
