import type { LocalMcpEntry } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useApiMutations } from '../src/api/hooks.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const FOUND: LocalMcpEntry[] = [
  {
    key: 'k-browsermcp',
    name: 'browsermcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@browsermcp/mcp@latest'],
    url: null,
    envKeys: [],
    sources: [
      { machineId: 'm-tw', harness: 'claude' },
      { machineId: 'm-mac', harness: 'opencode' },
    ],
    importable: true,
  },
  {
    key: 'k-browsermcp-mac',
    name: 'browsermcp-mac',
    transport: 'stdio',
    command: 'ssh',
    args: ['-T', 'macbook', "bash -c 'npx -y @browsermcp/mcp@2.5.0'"],
    url: null,
    envKeys: [],
    sources: [{ machineId: 'm-tw', harness: 'claude' }],
    importable: false,
  },
];

const roots: Root[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) root.unmount();
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.unstubAllGlobals();
});

function rootIn(host: unknown): Root {
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  return root;
}

function mountView(onImportLocal: (entry: LocalMcpEntry) => void): ElementNode {
  const { host } = installDom();
  const root = rootIn(host);
  flushSync(() => {
    root.render(
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(ConnectAppsView, {
          items: [],
          connectors: [],
          local: FOUND,
          runnerNames: new Map([
            ['m-tw', 'tw-dev'],
            ['m-mac', 'MacBook'],
          ]),
          authorizing: null,
          onImportLocal,
          onConnectCatalog: vi.fn(),
          onConnectComposio: vi.fn(),
          onManageConnector: vi.fn(),
          onOpenPlugins: vi.fn(),
        }),
      }),
    );
  });
  return host;
}

function rowOf(container: ElementNode, name: string): ElementNode {
  const section = descendants(container).find(
    (node) => node.getAttribute('data-testid') === 'mcp-local',
  );
  expect(section?.getAttribute('aria-label')).toBe('本机配置');
  const row = descendants(section as ElementNode).find(
    (node) => node.getAttribute('data-connector-card') === name,
  );
  expect(row).toBeDefined();
  return row as ElementNode;
}

function buttonsOf(row: ElementNode): ElementNode[] {
  return descendants(row).filter((node) => node.tagName === 'BUTTON');
}

describe('本机配置 lists host MCP entries until the owner imports them', () => {
  it('offers 导入 for an entry found on runners and passes its key on click', () => {
    const onImportLocal = vi.fn();
    const row = rowOf(mountView(onImportLocal), 'browsermcp');

    expect(row.textContent).toContain('tw-dev · Claude Code、MacBook · OpenCode');
    const [button] = buttonsOf(row);
    expect(button?.textContent.trim()).toBe('导入');
    flushSync(() => {
      button?.dispatchEvent(new TestEvent('click'));
    });
    expect(onImportLocal).toHaveBeenCalledWith(expect.objectContaining({ key: 'k-browsermcp' }));
  });

  it('says why a host-only entry cannot be imported and offers no button', () => {
    const row = rowOf(mountView(vi.fn()), 'browsermcp-mac');

    expect(row.textContent).toContain(
      '只在这台执行机上能用：Cairn 只用 npx、uvx、bunx、node、python、docker、pnpm 或自带的 cua-driver 启动 MCP。',
    );
    expect(buttonsOf(row)).toEqual([]);
  });

  it('imports through the local import endpoint with the entry key', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json({ id: 'c1' }, { status: 201 });
    });
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    let importLocal: ReturnType<typeof useApiMutations>['importLocalMcp'] | undefined;
    function Probe() {
      importLocal = useApiMutations('t1').importLocalMcp;
      return null;
    }
    const { host } = installDom();
    const root = rootIn(host);
    flushSync(() => {
      root.render(h(QueryClientProvider, { client: qc, children: h(Probe) }));
    });

    await importLocal?.mutateAsync('k-browsermcp');

    expect(calls).toEqual([
      { path: '/api/teams/t1/mcp-connectors/local/import', body: { key: 'k-browsermcp' } },
    ]);
    qc.clear();
  });
});
