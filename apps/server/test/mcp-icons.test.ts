import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mcpConnector } from '../src/db/schema.js';
import { refreshMcpIcons } from '../src/services/integrations/mcp-icons.js';
import { listMcpConnectors } from '../src/services/integrations/mcp-servers.js';
import { bootServer, type TestServer } from './helpers.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function avatar(owner: string): string {
  return `data:image/png;base64,${Buffer.concat([PNG, Buffer.from(owner)]).toString('base64')}`;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const REGISTRY: Record<string, () => Response> = {
  'https://registry.npmjs.org/@browsermcp%2fmcp/latest': () =>
    json({ repository: { type: 'git', url: 'git+https://github.com/BrowserMCP/mcp.git' } }),
  'https://registry.npmjs.org/@playwright%2fmcp/latest': () =>
    json({ repository: { url: 'git+https://github.com/microsoft/playwright-mcp.git' } }),
  'https://registry.npmjs.org/cua-driver/latest': () => new Response('Not Found', { status: 404 }),
  'https://pypi.org/pypi/cua-driver/json': () =>
    json({
      info: { home_page: null, project_urls: { Repository: 'https://github.com/trycua/cua' } },
    }),
};

function fakeFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const owner = /^https:\/\/github\.com\/([^/.]+)\.png\?size=64$/.exec(url)?.[1];
    if (owner !== undefined) {
      return new Response(Buffer.concat([PNG, Buffer.from(owner)]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    const answer = REGISTRY[url];
    if (answer === undefined) throw new Error(`unexpected fetch ${url}`);
    return answer();
  }) as typeof fetch;
}

function addStdio(s: TestServer, slug: string, command: string, args: string[]): void {
  s.db
    .insert(mcpConnector)
    .values({
      id: `mcp-${slug}`,
      teamId: s.team.id,
      slug,
      label: slug,
      transport: 'stdio',
      command,
      args,
      headerNames: [],
      status: 'unchecked',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function iconOf(s: TestServer, slug: string): string | null | undefined {
  return listMcpConnectors({ db: s.db, box: s.secretBox }, s.team.id).find(
    (record) => record.slug === slug,
  )?.iconUrl;
}

describe('MCP rows show the icon of the project they run', () => {
  test('npm packages and a PyPI-published program resolve to their GitHub owner avatar', async () => {
    const s = bootServer();
    addStdio(s, 'browsermcp', 'npx', ['-y', '@browsermcp/mcp@latest']);
    addStdio(s, 'playwright', 'npx', ['@playwright/mcp@latest', '--background']);
    addStdio(s, 'cua-driver', '/Users/alice/.local/bin/cua-driver', ['mcp']);
    const calls: string[] = [];

    await refreshMcpIcons({ db: s.db, fetch: fakeFetch(calls) });

    expect(iconOf(s, 'browsermcp')).toBe(avatar('BrowserMCP'));
    expect(iconOf(s, 'playwright')).toBe(avatar('microsoft'));
    expect(iconOf(s, 'cua-driver')).toBe(avatar('trycua'));
    expect(calls.some((url) => url.includes('/Users/'))).toBe(false);
  });

  test('a local script keeps the letter tile and never reaches the network', async () => {
    const s = bootServer();
    addStdio(s, 'my-tools', 'node', ['/x/server.js']);
    const calls: string[] = [];

    await refreshMcpIcons({ db: s.db, fetch: fakeFetch(calls) });

    expect(calls).toEqual([]);
    expect(iconOf(s, 'my-tools')).toBeNull();
    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.slug, 'my-tools')).get();
    expect(row?.iconUrl).toBe('');
  });

  test('a lookup that fails on the network is retried later, not stored as missing', async () => {
    const s = bootServer();
    addStdio(s, 'browsermcp', 'npx', ['-y', '@browsermcp/mcp@latest']);
    let attempts = 0;
    let now = 1_000;
    const failing = (async () => {
      attempts += 1;
      throw new Error('offline');
    }) as typeof fetch;

    await refreshMcpIcons({ db: s.db, fetch: failing, now: () => now });
    await refreshMcpIcons({ db: s.db, fetch: failing, now: () => now });
    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.slug, 'browsermcp')).get();
    expect(row?.iconUrl).toBeNull();
    expect(attempts).toBe(1);

    now += 11 * 60_000;
    await refreshMcpIcons({ db: s.db, fetch: fakeFetch([]), now: () => now });
    expect(iconOf(s, 'browsermcp')).toBe(avatar('BrowserMCP'));
  });
});
