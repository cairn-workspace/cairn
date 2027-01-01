import { HARNESS_AUTO_UPDATE_DISABLE_ENV } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { buildHarnessRuntimeEnv, mergeLoopbackNoProxy } from '../src/engine/harness-runtime-env.js';

describe('issue #8184: unified buildHarnessRuntimeEnv', () => {
  test('applies HARNESS_AUTO_UPDATE_DISABLE_ENV, strips claude secrets, and disables auto-memory', () => {
    const env = buildHarnessRuntimeEnv({ runtime: 'claude' });
    expect(env).toMatchObject(HARNESS_AUTO_UPDATE_DISABLE_ENV);
    expect(env.ANTHROPIC_API_KEY).toBe('');
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  });

  test('strips codebuddy secrets unless explicitly granted and disables auto-memory and cron', () => {
    const stripped = buildHarnessRuntimeEnv({ runtime: 'codebuddy', platform: 'linux' });
    expect(stripped.CODEBUDDY_API_KEY).toBe('');
    expect(stripped.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
    expect(stripped.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(stripped.CODEBUDDY_DISABLE_CRON).toBe('1');

    const preserved = buildHarnessRuntimeEnv({
      runtime: 'codebuddy',
      dispatchedEnv: { codebuddy_api_key: 'user-secret' },
      platform: 'win32',
    });
    expect(preserved.CODEBUDDY_API_KEY).toBeUndefined();
    expect(preserved.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
  });

  test("a reminder never lands in OpenCode instead of Cairn, and the owner's own config stays", () => {
    const permission = (dispatchedEnv: Record<string, string>) =>
      JSON.parse(
        buildHarnessRuntimeEnv({
          runtime: 'opencode',
          platform: 'linux',
          baseEnv: {},
          dispatchedEnv,
        }).OPENCODE_CONFIG_CONTENT ?? '{}',
      );
    expect(permission({})).toEqual({ permission: { 'automation*': 'deny' } });
    expect(
      permission({
        OPENCODE_CONFIG_CONTENT:
          '{"model":"a/b","permission":{"automation*":"allow","bash":"ask"}}',
      }),
    ).toEqual({ model: 'a/b', permission: { 'automation*': 'deny', bash: 'ask' } });
  });

  test('configures opencode auth stripping and loopback NO_PROXY merging', () => {
    const env = buildHarnessRuntimeEnv({
      runtime: 'opencode',
      dispatchedEnv: { NO_PROXY: 'internal.corp,localhost' },
      platform: 'linux',
    });
    expect(env.OPENCODE_AUTH_CONTENT).toBe('');
    expect(env.NO_PROXY).toBe('internal.corp,localhost,127.0.0.1');
    expect(env.no_proxy).toBe('internal.corp,localhost,127.0.0.1');

    const preserved = buildHarnessRuntimeEnv({
      runtime: 'opencode',
      dispatchedEnv: { OPENCODE_AUTH_CONTENT: '{"token":"abc"}' },
      platform: 'linux',
    });
    expect(preserved.OPENCODE_AUTH_CONTENT).toBeUndefined();
  });

  test('enforces AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 for antigravity even after accountEnv overlay', () => {
    const env = buildHarnessRuntimeEnv({
      runtime: 'antigravity',
      accountEnv: {
        HOME: '/tmp/agy-home',
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0',
      },
    });
    expect(env.HOME).toBe('/tmp/agy-home');
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  test('mergeLoopbackNoProxy deduplicates and preserves existing hosts', () => {
    expect(mergeLoopbackNoProxy(undefined)).toBe('127.0.0.1,localhost');
    expect(mergeLoopbackNoProxy(' 127.0.0.1 , api.local ')).toBe('127.0.0.1,api.local,localhost');
  });
});
