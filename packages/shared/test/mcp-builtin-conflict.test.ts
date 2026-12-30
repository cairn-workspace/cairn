import { describe, expect, test } from 'vitest';
import {
  builtinMcpConflictKind,
  classifyBrowserConnectorRole,
} from '../src/tools/mcp-builtin-conflict.js';

describe('builtinMcpConflictKind and classifyBrowserConnectorRole', () => {
  test('detects cua-driver desktop conflict across command path, slug, and args', () => {
    expect(
      builtinMcpConflictKind({
        name: 'cua-driver',
        command: '/Users/me/.local/bin/cua-driver',
        args: ['mcp'],
      }),
    ).toBe('desktop_cua');
    expect(builtinMcpConflictKind({ slug: 'cua_driver', command: 'node', args: [] })).toBe(
      'desktop_cua',
    );
    expect(
      builtinMcpConflictKind({
        slug: 'custom-desktop',
        command: 'npx',
        args: ['-y', '@cairn/cua-driver@latest'],
      }),
    ).toBe('desktop_cua');
  });

  test('distinguishes managed headless playwright from logged-in Chrome browsermcp', () => {
    const playwright = {
      slug: 'playwright',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    };
    expect(builtinMcpConflictKind(playwright)).toBe('managed_browser');
    expect(classifyBrowserConnectorRole(playwright)).toBe('managed_headless');

    const browsermcp = {
      slug: 'browsermcp',
      command: 'npx',
      args: ['-y', '@browsermcp/mcp@latest'],
    };
    expect(builtinMcpConflictKind(browsermcp)).toBeNull();
    expect(classifyBrowserConnectorRole(browsermcp)).toBe('user_chrome');

    expect(
      builtinMcpConflictKind({
        slug: 'github',
        command: 'npx',
        args: ['@modelcontextprotocol/server-github'],
      }),
    ).toBeNull();
    expect(classifyBrowserConnectorRole({ slug: 'github', command: 'npx', args: [] })).toBeNull();
  });
});
