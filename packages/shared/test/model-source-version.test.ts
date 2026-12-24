import { describe, expect, test } from 'vitest';
import {
  CLAUDE_CODE_MIN_CLI_VERSIONS,
  claudeCodeUpdateRequired,
  compareManagedVersions,
  isNewerManagedVersion,
} from '../src/records/model-source-version.js';

describe('model-source-version', () => {
  test('compareManagedVersions orders semver and numeric non-semver strings', () => {
    expect(compareManagedVersions('2.1.10', '2.1.2')).toBeGreaterThan(0);
    expect(compareManagedVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareManagedVersions('2.1', 'not-a-ver')).toBeLessThan(0);
    expect(compareManagedVersions('not-a-ver', '2.1')).toBeGreaterThan(0);
    expect(compareManagedVersions('rev-10', 'rev-2')).toBeGreaterThan(0);
    expect(compareManagedVersions('bbb', 'aaa')).toBeGreaterThan(0);
  });

  test('isNewerManagedVersion handles empty, semver, and non-semver comparisons', () => {
    expect(isNewerManagedVersion('1.0.0', null)).toBe(true);
    expect(isNewerManagedVersion('1.0.0', undefined)).toBe(true);
    expect(isNewerManagedVersion('1.0.0', '')).toBe(true);
    expect(isNewerManagedVersion('2.0.0', '1.9.9')).toBe(true);
    expect(isNewerManagedVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerManagedVersion('1.0.0', '2.0.0')).toBe(false);
    expect(isNewerManagedVersion('1.0.0', 'non-semver')).toBe(true);
    expect(isNewerManagedVersion('non-semver', '1.0.0')).toBe(true);
    expect(isNewerManagedVersion('abc', 'def')).toBe(true);
    expect(isNewerManagedVersion('abc', 'abc')).toBe(false);
  });

  test('claudeCodeUpdateRequired checks model minimum CLI version and strips [1m] suffix', () => {
    const min = CLAUDE_CODE_MIN_CLI_VERSIONS['claude-opus-4-7'];
    expect(min).toBe('2.1.111');
    expect(claudeCodeUpdateRequired('unknown-model', '1.0.0')).toBeNull();
    expect(claudeCodeUpdateRequired('claude-opus-4-7', null)).toBeNull();
    expect(claudeCodeUpdateRequired('claude-opus-4-7', 'invalid')).toBeNull();
    expect(claudeCodeUpdateRequired('claude-opus-4-7', '2.1.111')).toBeNull();
    expect(claudeCodeUpdateRequired('claude-opus-4-7', '2.1.200')).toBeNull();
    expect(claudeCodeUpdateRequired('claude-opus-4-7[1m]', '2.1.100')).toEqual({
      runtime: 'Claude Code',
      current: '2.1.100',
      required: '2.1.111',
    });
  });
});
