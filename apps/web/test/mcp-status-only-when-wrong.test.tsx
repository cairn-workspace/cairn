import type { McpConnectorRecord } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { ConnectAppsView } from '../src/resources/connect-apps/connect-apps-view.js';

const NOW = 1_766_000_000_000;

function stdioConnector(overrides: Partial<McpConnectorRecord>): McpConnectorRecord {
  return {
    id: 'mcp-cua',
    teamId: 't1',
    slug: 'cua-driver',
    label: 'cua-driver',
    catalogId: null,
    transport: 'stdio',
    url: null,
    command: '/Users/alice/.local/bin/cua-driver',
    args: ['mcp'],
    origin: 'local',
    sourceHarness: 'claude',
    sourceMachineId: 'm-mac',
    headerNames: [],
    authKind: 'none',
    account: null,
    status: 'unchecked',
    statusReason: null,
    toolCount: null,
    checkedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function renderConnected(connector: McpConnectorRecord): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ConnectAppsView, {
        items: [],
        connectors: [connector],
        runnerNames: new Map([
          ['m-tw', 'tw-dev'],
          ['m-mac', 'xmonsMac'],
        ]),
        authorizing: null,
        onConnectCatalog: vi.fn(),
        onConnectComposio: vi.fn(),
        onManageConnector: vi.fn(),
        onOpenPlugins: vi.fn(),
      }),
    }),
  );
}

describe('已接入 list shows an MCP status only when something is wrong', () => {
  it('shows no 未检查 badge for an MCP no runner has checked yet', () => {
    const html = renderConnected(stdioConnector({ status: 'unchecked' }));
    expect(html).toContain('data-connector-card="cua-driver"');
    expect(html).not.toContain('未检查');
  });

  it('names each runner a stdio MCP failed on, with the plain reason', () => {
    const html = renderConnected(
      stdioConnector({
        status: 'error',
        machineAvailability: {
          'm-tw': {
            available: false,
            reason: 'command not found: /Users/alice/.local/bin/cua-driver',
            checkedAt: NOW,
          },
          'm-mac': { available: true, reason: null, checkedAt: NOW },
        },
      }),
    );
    expect(html).toContain('无法连接');
    expect(html).toContain('tw-dev：找不到命令 /Users/alice/.local/bin/cua-driver');
    expect(html).not.toContain('xmonsMac');
  });

  it('says plainly when Cairn will never start the command on any runner', () => {
    const html = renderConnected(
      stdioConnector({
        status: 'error',
        statusReason: 'launcher_not_allowed',
        machineAvailability: {
          'm-mac': { available: true, reason: null, checkedAt: NOW },
        },
      }),
    );
    expect(html).toContain('这个命令不会在任何执行机上运行');
  });
});
