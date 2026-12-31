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

  test('detects conflicts via isolated command path, name, and versioned/unversioned args without slug hints', () => {
    expect(builtinMcpConflictKind({ command: '/Users/me/.local/bin/cua-driver' })).toBe(
      'desktop_cua',
    );
    expect(builtinMcpConflictKind({ name: 'cua-driver', command: 'node', args: [] })).toBe(
      'desktop_cua',
    );
    expect(builtinMcpConflictKind({ command: 'C:\\tools\\playwright-mcp.exe' })).toBe(
      'managed_browser',
    );
    expect(
      builtinMcpConflictKind({
        slug: 'custom-browser',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
      }),
    ).toBe('managed_browser');
    expect(
      builtinMcpConflictKind({
        slug: 'custom-browser-unscoped',
        command: 'npx',
        args: ['-y', 'playwright-mcp@1.2.3'],
      }),
    ).toBe('managed_browser');
    expect(
      classifyBrowserConnectorRole({
        slug: 'custom-chrome',
        command: 'npx',
        args: ['-y', '@browsermcp/mcp@latest'],
      }),
    ).toBe('user_chrome');
    expect(
      classifyBrowserConnectorRole({
        slug: 'custom-chrome-unscoped',
        command: 'npx',
        args: ['-y', 'browsermcp'],
      }),
    ).toBe('user_chrome');
    expect(builtinMcpConflictKind({ slug: 'github' })).toBeNull();
    expect(classifyBrowserConnectorRole({ slug: 'github', command: '   ' })).toBeNull();
  });
});
