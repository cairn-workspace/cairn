import { cn } from 'cn';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { AgentToolCatalogDialog } from './agent-tool-catalog-dialog.js';
import { agentToolSpread, agentToolSummaries } from './machine-alignment.js';
import { ResourceRow, RowDesc, RowMeta, RowText, RowTitle } from './parts.js';

export function AgentToolsSection({ machines }: { machines: readonly MachineRow[] }) {
  const { t } = useI18n();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const tools = agentToolSummaries(machines);

  return (
    <>
      <SettingsPanel
        header={
          <div className="flex w-full items-center justify-between gap-3">
            <h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('Agent 工具')}</h2>
            <Button
              variant="ghost"
              size="sm"
              data-testid="agent-tool-add-open"
              className="pointer-coarse:h-11"
              onClick={() => setCatalogOpen(true)}
            >
              <Plus aria-hidden strokeWidth={1.75} />
              {t('添加工具')}
            </Button>
          </div>
        }
      >
        <div data-testid="agent-tool-list" className="flex min-w-0 flex-col pb-1">
          {tools.length === 0 ? (
            <p className="m-0 px-4 pb-3 text-ui text-content-secondary">{t('暂无 Agent 工具')}</p>
          ) : (
            tools.map((tool) => (
              <ResourceRow
                key={tool.key}
                data-testid="agent-tool-row"
                data-tool={tool.key}
                className="min-h-12 gap-3"
              >
                <RuntimeBrandIcon runtime={tool.runtime ?? 'acp'} size={16} />
                <RowText>
                  <RowTitle>{tool.label}</RowTitle>
                  <RowDesc>
                    {tool.kind === 'acp'
                      ? t('ACP 代理')
                      : tool.version === undefined
                        ? t('版本不一')
                        : tool.pinned
                          ? t('服务器版本 v{version}', { version: tool.version })
                          : `v${tool.version}`}
                  </RowDesc>
                </RowText>
                <RowMeta className={cn(tool.driftOn > 0 && 'text-tint-fail-ink')}>
                  <span data-testid="agent-tool-spread">{agentToolSpread(tool, t)}</span>
                </RowMeta>
              </ResourceRow>
            ))
          )}
        </div>
      </SettingsPanel>
      <AgentToolCatalogDialog
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        machines={machines}
        scope={null}
      />
    </>
  );
}
