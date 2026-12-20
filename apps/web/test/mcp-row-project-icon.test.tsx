import type { McpConnectorRecord } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';

const NOW = 1_766_000_000_000;
const BROWSERMCP_AVATAR = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

function browsermcp(overrides: Partial<McpConnectorRecord> = {}): McpConnectorRecord {
  return {
    id: 'mcp-browsermcp',
    teamId: 't1',
    slug: 'browsermcp',
    label: 'browsermcp',
    catalogId: null,
    transport: 'stdio',
    url: null,
    command: 'npx',
    args: ['-y', '@browsermcp/mcp@latest'],
    origin: 'local',
    sourceHarness: 'claude',
    sourceMachineId: 'm-mac',
    headerNames: [],
    authKind: 'none',
    account: null,
    status: 'connected',
    statusReason: null,
    toolCount: 1,
    iconUrl: BROWSERMCP_AVATAR,
    checkedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function connectedRow(connector: McpConnectorRecord): string {
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ConnectAppsView, {
        items: [],
        connectors: [connector],
        runnerNames: new Map([['m-mac', 'xmonsMac']]),
        authorizing: null,
        onConnectCatalog: vi.fn(),
        onConnectComposio: vi.fn(),
        onManageConnector: vi.fn(),
        onOpenPlugins: vi.fn(),
      }),
    }),
  );
  const start = html.indexOf(`data-connector-card="${connector.label}"`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</button>', start));
}

describe('已接入 list shows the icon of the project an MCP runs', () => {
  it('a known package entry renders its icon, not letters', () => {
    const row = connectedRow(browsermcp());
    expect(row).toContain(`src="${BROWSERMCP_AVATAR}"`);
    expect(row).not.toContain('>BR<');
  });

  it('keeps the letter tile when nothing resolved', () => {
    const row = connectedRow(browsermcp({ iconUrl: null }));
    expect(row).not.toContain('<img');
    expect(row).toContain('>BR<');
  });
});
