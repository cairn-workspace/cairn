import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ComposioSnapshotToolkit, McpConnectorRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { AppTile } from '../src/resources/connect-apps/app-tile.js';
import { ComposioKeyDialog } from '../src/resources/connect-apps/composio-key-dialog.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';
import { CustomMcpView } from '../src/resources/connect-apps/custom-mcp-view.js';
import { deriveServerIdentity } from '../src/resources/mcp-connector-dialog.js';
import {
  filterDirectoryApps,
  mergeDirectoryApps,
} from '../src/resources/connect-apps/directory-merge.js';

function renderStatic(node: ReactElement): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, { initialLocale: 'zh', children: node }),
      ),
    ),
  );
}

const SAMPLE_TOOLKITS: ComposioSnapshotToolkit[] = [
  {
    slug: 'gmail',
    name: 'Gmail',
    description: 'Google email service',
    category: 'communication',
    logo: 'https://logos.composio.dev/api/gmail',
    tools: 63,
  },
  {
    slug: 'github',
    name: 'GitHub',
    description: 'Duplicate GitHub from Composio',
    category: 'developer tools',
    logo: 'https://logos.composio.dev/api/github',
    tools: 50,
  },
  {
    slug: 'slack',
    name: 'Slack',
    description: 'Team messaging',
    category: 'communication',
    logo: 'https://logos.composio.dev/api/slack',
    tools: 30,
  },
  {
    slug: 'acme_crm',
    name: 'Acme CRM',
    description: 'Custom CRM integration',
    category: 'sales',
    tools: 12,
  },
];

describe('directory-merge', () => {
  it('merges native, remote MCP, and Composio snapshot with B1 priority deduplication', () => {
    const merged = mergeDirectoryApps(SAMPLE_TOOLKITS);
    const githubMatches = merged.filter((item) => item.directoryKey === 'github');
    expect(githubMatches).toHaveLength(1);
    expect(githubMatches[0]?.source).toBe('native');

    const gmail = merged.find((item) => item.directoryKey === 'gmail');
    expect(gmail).toBeDefined();
    expect(gmail?.flagshipRank).toBe(0);

    const acme = merged.find((item) => item.id === 'acme_crm');
    expect(acme?.source).toBe('composio');
    expect(acme?.categories).toContain('sales');
  });

  it('filters merged apps by query and category', () => {
    const merged = mergeDirectoryApps(SAMPLE_TOOLKITS);
    const sales = filterDirectoryApps(merged, '', 'sales');
    expect(sales.some((item) => item.id === 'acme_crm')).toBe(true);
    expect(sales.some((item) => item.id === 'github')).toBe(false);

    const byQuery = filterDirectoryApps(merged, 'acme', 'all');
    expect(byQuery).toHaveLength(1);
    expect(byQuery[0]?.id).toBe('acme_crm');
  });
});

describe('AppTile', () => {
  it('renders decorative img with empty alt or monogram fallback', () => {
    const withLogo = renderStatic(
      createElement(AppTile, {
        name: 'Slack',
        catalogId: null,
        logoUrl: 'https://logos.composio.dev/api/slack',
      }),
    );
    expect(withLogo).toContain('<img');
    expect(withLogo).toContain('alt=""');

    const withFallback = renderStatic(
      createElement(AppTile, {
        name: 'Acme CRM',
        catalogId: null,
        logoUrl: null,
      }),
    );
    expect(withFallback).toContain('AC');
  });
});

describe('Connect Apps 3-layer views', () => {
  it('renders Layer 1 with search, categories, 40-item page cap, and scroll sentinel', () => {
    const extraToolkits: ComposioSnapshotToolkit[] = Array.from({ length: 60 }, (_, idx) => ({
      slug: `extra_app_${idx}`,
      name: `Extra App ${idx}`,
      description: `Description ${idx}`,
      category: 'productivity',
      tools: 5,
    }));
    const items = mergeDirectoryApps(extraToolkits);
    const html = renderStatic(
      createElement(ConnectAppsView, {
        items,
        connectors: [],
        local: [],
        authorizing: null,
        onConnectCatalog: vi.fn(),
        onConnectComposio: vi.fn(),
        onManageConnector: vi.fn(),
        onOpenPlugins: vi.fn(),
      }),
    );
    expect(html).toContain('data-testid="connect-apps-search"');
    expect(html).toContain('data-testid="connect-apps-categories"');
    expect(html).not.toContain('data-testid="connect-apps-view-apps"');
    expect(html).toContain('data-testid="connect-apps-view-plugins"');
    expect(html).toContain('0 个已连接');
    expect(html).toContain('data-testid="mcp-catalog"');
    expect(html).toContain('data-testid="connect-apps-scroll-sentinel"');
    expect(html).not.toContain('data-testid="connect-apps-show-more"');
    const cardCount = (html.match(/data-connector-card="[^"]+"/g) ?? []).length;
    expect(cardCount).toBe(40);

    const connectAppsSource = readFileSync(
      resolve(import.meta.dirname, '../src/resources/connect-apps/connect-apps-view.tsx'),
      'utf8',
    );
    expect(connectAppsSource).not.toContain('color-mix(in_oklch');
    expect(connectAppsSource).not.toContain('hover:bg-hover');
  });

  it('renders clean empty and populated CustomMcpView without examples or Composio key card', () => {
    const emptyHtml = renderStatic(
      createElement(CustomMcpView, {
        customConnectors: [],
        local: [],
        onBack: vi.fn(),
        onAddServer: vi.fn(),
        onManageConnector: vi.fn(),
      }),
    );
    expect(emptyHtml).toContain('data-testid="connect-apps-custom-mcp-view"');
    expect(emptyHtml).toContain('data-testid="mcp-add-server"');
    expect(emptyHtml).toContain('data-testid="custom-mcp-empty"');
    expect(emptyHtml).toContain('rounded-(--radius-control)');
    expect(emptyHtml).not.toContain('data-testid="custom-mcp-examples"');
    expect(emptyHtml).not.toContain('data-testid="composio-key-section"');
    expect(emptyHtml).not.toContain('暂无已安装技能');

    const now = Date.now();
    const connectors: McpConnectorRecord[] = [
      {
        id: 'mcp-1',
        teamId: 't1',
        slug: 'linear',
        label: 'Linear',
        catalogId: null,
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        headerNames: [],
        authKind: 'oauth',
        account: null,
        status: 'connected',
        statusReason: null,
        toolCount: 14,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'mcp-2',
        teamId: 't1',
        slug: 'deepwiki',
        label: 'DeepWiki',
        catalogId: null,
        transport: 'http',
        url: 'https://mcp.deepwiki.com/mcp',
        headerNames: [],
        authKind: 'none',
        account: null,
        status: 'connected',
        statusReason: null,
        toolCount: 3,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const populatedHtml = renderStatic(
      createElement(CustomMcpView, {
        customConnectors: connectors,
        local: [],
        onBack: vi.fn(),
        onAddServer: vi.fn(),
        onManageConnector: vi.fn(),
      }),
    );
    expect(populatedHtml).toContain('Linear');
    expect(populatedHtml).toContain('mcp.linear.app');
    expect(populatedHtml).toContain('DeepWiki');
    expect(populatedHtml).toContain('mcp.deepwiki.com');
    expect(populatedHtml).toContain('管理');
    expect(populatedHtml).not.toContain('data-testid="custom-mcp-empty"');
  });

  it('derives server label and slug from https and local/private http URLs and keeps CustomServerDialog collapsed by default', () => {
    expect(deriveServerIdentity('https://mcp.linear.app/mcp')).toEqual({
      label: 'Linear',
      slug: 'linear',
    });
    expect(deriveServerIdentity('https://mcp.deepwiki.com/mcp')).toEqual({
      label: 'Deepwiki',
      slug: 'deepwiki',
    });
    expect(deriveServerIdentity('https://team-wiki.example.com/sse')).toEqual({
      label: 'Team Wiki',
      slug: 'team-wiki',
    });
    expect(deriveServerIdentity('http://localhost:3000/mcp')).toEqual({
      label: 'Localhost',
      slug: 'localhost',
    });
    expect(deriveServerIdentity('http://127.0.0.1:8080/mcp')).toEqual({
      label: '127.0.0.1',
      slug: '127-0-0-1',
    });
    expect(deriveServerIdentity('http://100.64.12.34:9000/mcp')).toEqual({
      label: '100.64.12.34',
      slug: '100-64-12-34',
    });
    expect(deriveServerIdentity('http://studio-mac.tail4c2a.ts.net:8080/mcp')).toEqual({
      label: 'Studio Mac',
      slug: 'studio-mac',
    });
    expect(deriveServerIdentity('http://example.com/mcp')).toEqual({
      label: '',
      slug: '',
    });

    const dialogSource = readFileSync(
      resolve(import.meta.dirname, '../src/resources/mcp-connector-dialog.tsx'),
      'utf8',
    );
    expect(dialogSource).toContain('data-testid="mcp-url-input"');
    expect(dialogSource).toContain('data-testid="mcp-advanced-toggle"');
    expect(dialogSource).toContain('data-testid="mcp-advanced-panel"');
    expect(dialogSource).not.toContain('data-testid="mcp-paste-input"');
  });

  it('renders ComposioKeyDialog when closed as empty and enforces password/link attributes', () => {
    const closedHtml = renderStatic(
      createElement(ComposioKeyDialog, {
        open: false,
        live: false,
        teamId: undefined,
        targetApp: { slug: 'slack', name: 'Slack' },
        onClose: vi.fn(),
      }),
    );
    expect(closedHtml).toBe('');

    const source = readFileSync(
      resolve(import.meta.dirname, '../src/resources/connect-apps/composio-key-dialog.tsx'),
      'utf8',
    );
    expect(source).toContain('data-testid="composio-key-dialog"');
    expect(source).toContain('https://app.composio.dev/settings');
    expect(source).toContain('spellCheck={false}');
    expect(source).toContain('autoComplete="off"');
    expect(source).toContain('保存并连接 {name}');
  });
});
