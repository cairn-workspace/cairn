import { describe, expect, test } from 'vitest';
import {
  isHotStampRunnerVersion,
  isRemoteServerOlder,
  isServerVersionNewer,
  isValidSemverVersion,
} from '../src/index.js';

describe('server-version hot-stamp handling', () => {
  test('isHotStampRunnerVersion matches 0.2.0-hot.* semver stamps only', () => {
    expect(isHotStampRunnerVersion('0.2.0-hot.20261214171008.g915cb6f')).toBe(true);
    expect(isHotStampRunnerVersion('0.1.1306')).toBe(false);
    expect(isHotStampRunnerVersion('0.2.0')).toBe(false);
    expect(isHotStampRunnerVersion('invalid')).toBe(false);
    expect(isHotStampRunnerVersion(null)).toBe(false);
    expect(isHotStampRunnerVersion(undefined)).toBe(false);
  });

  test('isServerVersionNewer allows escaping 0.2.0-hot.* to 0.1.x while rejecting real downgrades', () => {
    expect(isServerVersionNewer('0.1.1306', '0.2.0-hot.20261214171008.g915cb6f')).toBe(true);
    expect(isServerVersionNewer('0.2.0-hot.20261214171008.g915cb6f', '0.1.1306')).toBe(false);
    expect(
      isServerVersionNewer(
        '0.2.0-hot.20261214180000.g1111111',
        '0.2.0-hot.20261214171008.g915cb6f',
      ),
    ).toBe(true);
    expect(
      isServerVersionNewer(
        '0.2.0-hot.20261214171008.g915cb6f',
        '0.2.0-hot.20261214180000.g1111111',
      ),
    ).toBe(false);
    expect(isServerVersionNewer('0.1.1306', '0.1.1307')).toBe(false);
    expect(isServerVersionNewer('0.1.1307', '0.1.1306')).toBe(true);
    expect(isServerVersionNewer(null, '0.1.1306')).toBe(false);
    expect(isServerVersionNewer('0.1.1306', null)).toBe(false);
  });
});

describe('isValidSemverVersion, non-semver fallback, and isRemoteServerOlder', () => {
  test('accepts only canonical semver strings in isValidSemverVersion', () => {
    expect(isValidSemverVersion('0.2.3')).toBe(true);
    expect(isValidSemverVersion('v0.2.3')).toBe(false);
    expect(isValidSemverVersion('invalid')).toBe(false);
  });

  test('falls back to string inequality when either version is non-semver', () => {
    expect(isServerVersionNewer('dev-2', 'dev-1')).toBe(true);
    expect(isServerVersionNewer('dev-1', 'dev-1')).toBe(false);
  });

  test('detects older remote servers while exempting null, invalid, and 0.0.0 app versions', () => {
    expect(isRemoteServerOlder(null, '0.2.3')).toBe(false);
    expect(isRemoteServerOlder('invalid', '0.2.3')).toBe(false);
    expect(isRemoteServerOlder('0.2.2', 'invalid')).toBe(false);
    expect(isRemoteServerOlder('0.2.2', '0.0.0')).toBe(false);
    expect(isRemoteServerOlder('0.2.2', '0.2.3')).toBe(true);
    expect(isRemoteServerOlder('0.2.3', '0.2.3')).toBe(false);
    expect(isRemoteServerOlder('0.2.4', '0.2.3')).toBe(false);
  });
});
