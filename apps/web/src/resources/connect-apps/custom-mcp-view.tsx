import type { McpConnectorRecord } from '@cairn/shared';
import { Code2, Plus, Server } from 'lucide-react';
import { BackButton } from '../../components/back-button.js';
import { SettingsCard } from '../../components/settings-list.js';
import { Button } from '../../components/ui/button.js';
import { useI18n } from '../../i18n/provider.js';
import { type LocalMcpRow, LocalMcpSection } from './local-mcp-section.js';

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** Direct Custom MCP panel: header and configured servers. */
export function CustomMcpView({
  customConnectors,
  local,
  onBack,
  onAddServer,
  onManageConnector,
}: {
  customConnectors: readonly McpConnectorRecord[];
  local: readonly LocalMcpRow[];
  onBack: () => void;
  onAddServer: () => void;
  onManageConnector: (connector: McpConnectorRecord) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="mt-2 flex flex-col gap-5" data-testid="connect-apps-custom-mcp-view">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <BackButton label={t('应用')} onClick={onBack} testId="connect-apps-back-apps" />

          <Button variant="primary" onClick={onAddServer} data-testid="mcp-add-server">
            <Plus aria-hidden strokeWidth={1.75} className="size-4" />
            {t('添加 MCP 服务器')}
          </Button>
        </div>

        <div className="flex flex-col gap-1">
          <h2 className="m-0 flex items-center gap-2 font-heading text-title font-semibold text-foreground">
            <Code2 aria-hidden className="size-5 text-content-secondary" />
            <span>{t('自定义 MCP')}</span>
          </h2>
          <p className="m-0 text-ui text-content-secondary">
            {t('统一管理远程地址或本机命令（stdio）MCP 服务器，自动同步到所有已接入执行机。')}
          </p>
        </div>
      </div>

      {customConnectors.length > 0 ? (
        <SettingsCard>
          <div>
            {customConnectors.map((connector) => {
              const targetLabel =
                connector.transport === 'stdio'
                  ? [connector.command ?? '', ...(connector.args ?? [])].join(' ').trim()
                  : hostOf(connector.url ?? '');
              const unavailable =
                connector.machineAvailability != null &&
                Object.values(connector.machineAvailability).some((a) => !a.available);
              const scopeLabel = connector.scope === 'project' ? t('项目') : t('全局');
              const harnessLabel =
                connector.sourceHarness === 'shared'
                  ? t('共享目录')
                  : (connector.sourceHarness?.trim() ?? '');
              const originLabel =
                connector.origin === 'local'
                  ? t('本机发现{harness}', {
                      harness: harnessLabel !== '' ? ` · ${harnessLabel}` : '',
                    })
                  : harnessLabel !== ''
                    ? harnessLabel
                    : null;
              const baseMeta =
                connector.status === 'connected' && connector.toolCount !== null
                  ? t('{host} · {n} 个工具', { host: targetLabel, n: String(connector.toolCount) })
                  : targetLabel;
              const meta = [
                scopeLabel,
                originLabel,
                unavailable ? t('本机未安装/不可用') : null,
                baseMeta,
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <div
                  key={connector.id}
                  data-testid="custom-mcp-row"
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <span
                      aria-hidden
                      className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) border border-border bg-card text-foreground"
                    >
                      <Server className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-ui font-medium text-foreground">
                        {connector.label}
                      </div>
                      <p className="m-0 truncate text-ui text-content-secondary">{meta}</p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="px-3"
                    onClick={() => onManageConnector(connector)}
                    aria-label={t('管理 {name}', { name: connector.label })}
                  >
                    {t('管理')}
                  </Button>
                </div>
              );
            })}
          </div>
        </SettingsCard>
      ) : (
        <p className="m-0 text-ui text-content-secondary" data-testid="custom-mcp-empty">
          {t('尚未添加自定义 MCP 服务器。')}
        </p>
      )}

      <LocalMcpSection local={local} />
    </div>
  );
}
