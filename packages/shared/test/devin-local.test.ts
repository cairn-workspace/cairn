import { describe, expect, test } from 'vitest';
import { compareVersions } from '../src/models/antigravity-local.js';
import {
  devinAuthCredentialsPaths,
  devinAuthEnv,
  devinKeyFromToml,
  isDevinApiToken,
} from '../src/models/devin-local.js';

describe('devinKeyFromToml', () => {
  test('pulls the double-quoted key', () => {
    const toml = [
      'windsurf_api_key = "wsk-real-key"',
      'api_server_url = "https://server.codeium.com"',
    ].join('\n');
    expect(devinKeyFromToml(toml)).toBe('wsk-real-key');
  });

  test('finds the key after other entries', () => {
    const toml =
      'api_server_url = "https://x"\nwindsurf_api_key = "wsk-late"\ndevin_api_url = "https://y"';
    expect(devinKeyFromToml(toml)).toBe('wsk-late');
  });

  test('accepts a single-quoted value', () => {
    expect(devinKeyFromToml("windsurf_api_key = 'wsk-single'")).toBe('wsk-single');
  });

  test('supports new Devin Auth formats (devin_api_token, JSON, env lines, devin configure)', () => {
    expect(devinKeyFromToml('devin_api_token = "cog_abc123"')).toBe('cog_abc123');
    expect(devinKeyFromToml('{"DEVIN_API_TOKEN": "cog_json_123"}')).toBe('cog_json_123');
    expect(devinKeyFromToml('export DEVIN_API_TOKEN="cog_env_123"')).toBe('cog_env_123');
    expect(devinKeyFromToml('devin configure --token cog_cli_123')).toBe('cog_cli_123');
  });

  test('returns null when the key is absent or empty', () => {
    expect(devinKeyFromToml('api_server_url = "https://x"')).toBeNull();
    expect(devinKeyFromToml('windsurf_api_key = ""')).toBeNull();
    expect(devinKeyFromToml('')).toBeNull();
  });
});

describe('devinAuthEnv', () => {
  test('maps cog_ tokens to DEVIN_API_TOKEN and legacy tokens to WINDSURF_API_KEY', () => {
    expect(isDevinApiToken('cog_test_token')).toBe(true);
    expect(isDevinApiToken('wsk-legacy-token')).toBe(false);
    expect(devinAuthEnv('cog_test_token')).toEqual({ DEVIN_API_TOKEN: 'cog_test_token' });
    expect(devinAuthEnv('wsk-legacy-token')).toEqual({ WINDSURF_API_KEY: 'wsk-legacy-token' });
    expect(devinAuthCredentialsPaths('/tmp/h')).toContain('/tmp/h/.config/devin/credentials.toml');
  });
});

describe('compareVersions', () => {
  test('sorts dotted versions numerically', () => {
    expect(['3000.1.0', '3000.13.4', '3000.2.0'].sort((a, b) => compareVersions(b, a))).toEqual([
      '3000.13.4',
      '3000.2.0',
      '3000.1.0',
    ]);
    expect(compareVersions('1.10', '1.2')).toBeGreaterThan(0);
    expect(compareVersions('1.5.0', '1.5.0')).toBe(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('alpha', 'beta')).toBeLessThan(0);
  });

  test('follows semver ordering for prereleases, build metadata, and v-prefixes', () => {
    expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBeLessThan(0);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
    expect(compareVersions('v2.1.0', '2.0.9')).toBeGreaterThan(0);
  });
});
