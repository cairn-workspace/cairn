import { describe, expect, test } from 'vitest';
import { probeSafeEnv } from '../src/harnesses/probe-env.js';

describe('probeSafeEnv', () => {
  test('adds MCP-suppression and auto-update-suppression vars for antigravity without clobbering credential paths', () => {
    const env = probeSafeEnv('antigravity', {
      HOME: '/tmp/user-home',
      GEMINI_HOME: '/tmp/gemini-home',
      PATH: '/usr/bin',
    });
    expect(env.HOME).toBe('/tmp/user-home');
    expect(env.GEMINI_HOME).toBe('/tmp/gemini-home');
    expect(env.CAIRN_PROBE_NO_MCP).toBe('1');
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(env.AGY_DISABLE_MCP).toBe('1');
    expect(env.GEMINI_CLI_NO_MCP).toBe('1');
    expect(env.MCP_DISABLED).toBe('1');
  });

  test('preserves explicit caller overrides when already present', () => {
    const env = probeSafeEnv('antigravity', {
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
      AGY_DISABLE_MCP: '0',
    });
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('false');
    expect(env.AGY_DISABLE_MCP).toBe('0');
    expect(env.CAIRN_PROBE_NO_MCP).toBe('1');
  });

  test('adds probe-safe MCP-suppression vars for claude, codebuddy, and doubao', () => {
    const claudeEnv = probeSafeEnv('claude', { PATH: '/usr/bin' });
    expect(claudeEnv.CAIRN_PROBE_NO_MCP).toBe('1');
    expect(claudeEnv.CLAUDE_CODE_DISABLE_MCP).toBe('1');
    expect(claudeEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');

    const codebuddyEnv = probeSafeEnv('codebuddy', { PATH: '/usr/bin' });
    expect(codebuddyEnv.CAIRN_PROBE_NO_MCP).toBe('1');
    expect(codebuddyEnv.MCP_DISABLED).toBe('1');

    const doubaoEnv = probeSafeEnv('doubao', { PATH: '/usr/bin' });
    expect(doubaoEnv.CAIRN_PROBE_NO_MCP).toBe('1');
    expect(doubaoEnv.MCP_DISABLED).toBe('1');
  });
});
