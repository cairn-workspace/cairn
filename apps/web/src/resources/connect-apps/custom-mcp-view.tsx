import type { McpConnectorRecord } from '@cairn/shared';
import { ArrowLeft, Code2, Plus, Server } from 'lucide-react';
import type { mapMcpServers } from '../../api/mappers.js';

type LocalMcpRow = ReturnType<typeof mapMcpServers>[number];

import { SettingsCard } from '../../components/settings-list.js';
import { useI18n } from '../../i18n/provider.js';
import {
  ResourceList,
  ResourceRow,
  RowDesc,
  RowLine,
  RowMeta,
  RowText,
  RowTitle,
} from '../parts.js';

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

const TACTILE_PILL_CLS =
  'inline-flex h-7 shrink-0 items-center justify-center rounded-full bg-secondary px-3 text-ui font-medium text-foreground select-none hover:bg-[color-mix(in_srgb,var(--secondary),var(--foreground)_8%)] active:bg-[color-mix(in_srgb,var(--secondary),var(--foreground)_14%)] disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)';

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
          <button
            type="button"
            onClick={onBack}
            data-testid="connect-apps-back-apps"
            className="inline-flex h-7 items-center gap-1.5 self-start rounded-(--radius-control) px-2 text-ui font-medium text-content-secondary select-none hover:bg-menu-hover hover:text-foreground active:bg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
          >
            <ArrowLeft aria-hidden className="size-4" />
            {t('应用')}
          </button>

          <button
            type="button"
            onClick={onAddServer}
            data-testid="mcp-add-server"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-foreground px-3.5 text-ui font-medium text-background select-none hover:bg-foreground/90 active:bg-foreground/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--focus-ring)"
          >
            <Plus aria-hidden strokeWidth={1.75} className="size-4" />
            {t('添加 MCP 服务器')}
          </button>
        </div>

        <div className="flex flex-col gap-1">
          <h2 className="m-0 flex items-center gap-2 font-heading text-title font-semibold text-foreground">
            <Code2 aria-hidden className="size-5 text-content-secondary" />
            <span>{t('自定义 MCP')}</span>
          </h2>
          <p className="m-0 text-ui text-content-secondary">
            {t('通过远程地址添加任意 MCP 服务器。')}
          </p>
        </div>
      </div>

      {customConnectors.length > 0 ? (
        <SettingsCard>
          <div className="divide-y divide-border-subtle">
            {customConnectors.map((connector) => {
              const host = hostOf(connector.url ?? '');
              const meta =
                connector.status === 'connected' && connector.toolCount !== null
                  ? t('{host} · {n} 个工具', { host, n: String(connector.toolCount) })
                  : host;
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
                  <button
                    type="button"
                    className={TACTILE_PILL_CLS}
                    onClick={() => onManageConnector(connector)}
                    aria-label={t('管理 {name}', { name: connector.label })}
                  >
                    {t('管理')}
                  </button>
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

      {local.length > 0 && (
        <section aria-label={t('本机配置')} data-testid="mcp-local" className="flex flex-col gap-2">
          <h3 className="m-0 text-ui font-medium text-content-secondary">{t('本机配置')}</h3>
          <ResourceList className="mt-0">
            {local.map((server) => (
              <ResourceRow mcp key={server.name}>
                <RowText>
                  <RowLine>
                    <RowTitle>{server.name}</RowTitle>
                    <RowMeta>{t(server.kind)}</RowMeta>
                  </RowLine>
                  <RowDesc>{server.url}</RowDesc>
                </RowText>
                <RowMeta>{t(server.ago)}</RowMeta>
              </ResourceRow>
            ))}
          </ResourceList>
        </section>
      )}
    </div>
  );
}
