import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { mapSkills } from '../src/api/mappers-resources.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CustomMcpView } from '../src/resources/connect-apps/custom-mcp-view.js';
import { McpConnectorDialog } from '../src/resources/mcp-connector-dialog.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DialogShell: ({ title, children, footer }: { title: string; children: ReactNode; footer?: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      {children}
      {footer}
    </div>
  ),
  DIALOG_BUTTON: '',
}));

describe('s290 unified Skills & MCP UI constraints', () => {
  it('supports stdio transport, 2-tier global/project scope, and has ZERO os dropdown in McpConnectorDialog', () => {
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider initialLocale="zh">
          <McpConnectorDialog
            target={{ kind: 'custom' }}
            live={false}
            teamId="t-1"
            onClose={() => {}}
            onSignIn={() => {}}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('当前仅支持');
    expect(html).toContain('stdio');
    expect(html).toContain('全局');
    expect(html).toContain('项目');
    expect(html).not.toMatch(/name="os"|操作系统|目标系统/i);
  });

  it('renders locally discovered stdio MCP with unavailable badge and zero per-machine sync toggles', () => {
    const now = Date.now();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <CustomMcpView
          customConnectors={[
            {
              id: 'c-1',
              teamId: 't-1',
              slug: 'local-fs',
              label: 'Local FS',
              catalogId: null,
              transport: 'stdio',
              url: null,
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem'],
              scope: 'global',
              projectId: null,
              enabled: true,
              machineIds: null,
              origin: 'local',
              sourceHarness: 'claude',
              sourceMachineId: 'm-1',
              machineAvailability: {
                'm-1': { available: false, reason: 'command_not_found', checkedAt: now },
              },
              headerNames: [],
              authKind: 'none',
              account: null,
              status: 'unchecked',
              statusReason: null,
              toolCount: null,
              checkedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ]}
          local={[]}
          onBack={() => {}}
          onAddServer={() => {}}
          onManageConnector={() => {}}
        />
      </I18nProvider>,
    );
    expect(html).toContain('Local FS');
    expect(html).toContain('本机发现');
    expect(html).toContain('claude');
    expect(html).toContain('本机未安装/不可用');
    expect(html).not.toContain('暂停同步');
  });
  it("handles null machineAvailability without throwing and preserves skill origin/enabled in mapSkills", () => {
    const now = Date.now();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh">
        <CustomMcpView
          customConnectors={[
            {
              id: "c-null-avail",
              teamId: "t-1",
              slug: "team-wiki",
              label: "Team Wiki",
              catalogId: null,
              transport: "http",
              url: "https://mcp.wiki.example.com",
              scope: "project",
              projectId: "p-1",
              enabled: true,
              machineIds: null,
              origin: "cairn",
              sourceHarness: null,
              sourceMachineId: null,
              machineAvailability: JSON.parse('null'),
              headerNames: [],
              authKind: "none",
              account: null,
              status: "connected",
              statusReason: null,
              toolCount: 4,
              checkedAt: now,
              createdAt: now,
              updatedAt: now,
            },
          ]}
          local={[]}
          onBack={() => {}}
          onAddServer={() => {}}
          onManageConnector={() => {}}
        />
      </I18nProvider>,
    );
    expect(html).toContain("Team Wiki");
    expect(html).toContain("项目");

    const mapped = mapSkills([
      {
        id: "sk-1",
        teamId: "t-1",
        name: "local-claude-skill",
        description: "from claude",
        enabled: false,
        origin: "local",
        sourceHarness: "claude",
      },
    ]);
    expect(mapped[0]?.enabled).toBe(false);
    expect(mapped[0]?.origin).toBe("local");
    expect(mapped[0]?.sourceHarness).toBe("claude");
  });
});
