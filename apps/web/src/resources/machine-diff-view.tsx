import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { OAR_HARNESS_CATALOG } from '@cairn/shared';
import { cn } from 'cn';
import { Plus, Trash2 } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { useRemoveAcpAgent } from '../api/runner-runtimes.js';
import { relativeTime } from '../board/rel-time.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { machineDisplayName, machinePlatformLabel } from '../components/machine-label.js';
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { EmbeddedShell } from '../pages/shell.js';
import { AgentToolCatalogDialog } from './agent-tool-catalog-dialog.js';
import {
  alignmentLabel,
  authStatusLabel,
  gapVersions,
  installStatusLabel,
  isMachineOnline,
  machineAlignment,
  machineCapabilitiesOf,
  machineInventory,
} from './machine-alignment.js';
import { RetryAlignButton } from './machine-row.js';
import { ResourceRow, RowDesc, RowMeta, RowText, RowTitle } from './parts.js';

function SectionTitle({ children }: { children: string }) {
  return <h2 className={SETTINGS_SECTION_TITLE_CLS}>{children}</h2>;
}

function FactRow({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <ResourceRow className="min-h-11">
      <RowText>
        <RowTitle className="text-content-secondary">{label}</RowTitle>
      </RowText>
      <RowMeta className="min-w-0 truncate text-foreground">
        <span data-testid={testId}>{value}</span>
      </RowMeta>
    </ResourceRow>
  );
}

function harnessLabel(entry: OarRuntimeInventoryEntry): string {
  return OAR_HARNESS_CATALOG[entry.runtime]?.label ?? entry.runtime;
}

export function MachineDiffView({
  machine,
  machines,
  now,
  onBack,
}: {
  machine: MachineRow;
  machines: MachineRow[];
  now: number;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const shell = useContext(EmbeddedShell);
  const setBreadcrumbTail = shell?.setBreadcrumbTail;
  const removeAcpMutation = useRemoveAcpAgent(teamId);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const displayName = machineDisplayName(machine);
  const online = isMachineOnline(machine);
  const alignment = machineAlignment(machine, now);
  const capabilities = machineCapabilitiesOf(machine);
  const hw = capabilities?.hardware;
  const installed = machineInventory(machine).filter(
    (entry) => entry.installState === 'available' || entry.installState === 'installing',
  );
  const acpAgents = capabilities?.acp?.agents ?? [];

  useEffect(() => {
    setBreadcrumbTail?.({ label: displayName, onBack });
    return () => setBreadcrumbTail?.(null);
  }, [displayName, onBack, setBreadcrumbTail]);

  const statusText = online
    ? t('在线')
    : machine.lastSeenAt != null
      ? t('离线 · {ago}', { ago: relativeTime(machine.lastSeenAt, now, t) })
      : t('离线');
  const hardwareText = [
    ...(hw?.cpuCores !== undefined ? [t('{cores} 核', { cores: hw.cpuCores })] : []),
    ...(hw?.memoryTotalMb !== undefined && hw.memoryTotalMb > 0
      ? [t('{mem} GB 内存', { mem: Math.max(1, Math.round(hw.memoryTotalMb / 1024)) })]
      : []),
    ...(hw?.diskFreeMb !== undefined
      ? [t('剩余磁盘 {disk} GB', { disk: Math.max(0, Math.round(hw.diskFreeMb / 1024)) })]
      : []),
  ].join(' · ');
  const alignmentText = alignmentLabel(alignment, t);

  const removeAcp = (agentId: string) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    removeAcpMutation.mutate(
      { machineId: machine.id ?? '', agentId },
      {
        onSuccess: () => toastSuccess(t('已移除 ACP 代理 {id}', { id: agentId })),
        onError: (err) => toastError(t('移除 ACP 代理失败，请重试'), err),
      },
    );
  };

  return (
    <div
      data-testid="machine-diff-view"
      data-machine-id={machine.id}
      className="flex min-w-0 flex-col gap-3"
    >
      <SettingsPanel header={<SectionTitle>{t('概况')}</SectionTitle>}>
        <div className="flex min-w-0 flex-col pb-1">
          <ResourceRow className="min-h-11">
            <RowText>
              <RowTitle className="text-content-secondary">{t('状态')}</RowTitle>
            </RowText>
            <RowMeta className="inline-flex items-center gap-1.5 text-foreground">
              <span
                aria-hidden
                className={cn(
                  'size-1.5 flex-none rounded-full',
                  online ? 'bg-running' : 'bg-content-faint',
                )}
              />
              <span data-testid="machine-diff-status">{statusText}</span>
            </RowMeta>
          </ResourceRow>
          <FactRow label={t('系统')} value={machinePlatformLabel(machine) ?? t('系统未知')} />
          {hardwareText !== '' && <FactRow label={t('硬件')} value={hardwareText} />}
          {machine.cliVersion !== undefined && (
            <FactRow label={t('Cairn 版本')} value={`v${machine.cliVersion}`} />
          )}
        </div>
      </SettingsPanel>

      {alignment.phase !== 'untracked' && (alignment.gaps.length > 0 || online) && (
        <SettingsPanel
          header={
            <div className="flex w-full items-center justify-between gap-3">
              <SectionTitle>{t('与服务器的差异')}</SectionTitle>
              {alignment.phase === 'stalled' && <RetryAlignButton machine={machine} />}
            </div>
          }
        >
          <div data-testid="machine-diff-gaps" className="flex min-w-0 flex-col pb-1">
            {alignment.gaps.length === 0 ? (
              <p className="m-0 px-4 pb-3 text-ui text-content-secondary">{alignmentText}</p>
            ) : (
              alignment.gaps.map((gap) => (
                <ResourceRow
                  key={gap.runtime}
                  data-testid="machine-diff-gap"
                  data-runtime={gap.runtime}
                  className="min-h-12 gap-3"
                >
                  <RuntimeBrandIcon runtime={gap.runtime} size={16} />
                  <RowText>
                    <RowTitle>{gap.label}</RowTitle>
                    <RowDesc className="tabular-nums">{gapVersions(gap, t)}</RowDesc>
                  </RowText>
                  <RowMeta className={cn(gap.stalled && online && 'text-tint-fail-ink')}>
                    {!online ? t('离线') : gap.stalled ? t('未能自动对齐') : t('正在对齐')}
                  </RowMeta>
                </ResourceRow>
              ))
            )}
          </div>
        </SettingsPanel>
      )}

      <SettingsPanel
        header={
          <div className="flex w-full items-center justify-between gap-3">
            <SectionTitle>{t('Agent 工具')}</SectionTitle>
            {online && machine.id != null && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="machine-diff-add-tool"
                className="pointer-coarse:h-11"
                onClick={() => setCatalogOpen(true)}
              >
                <Plus aria-hidden strokeWidth={1.75} />
                {t('添加工具')}
              </Button>
            )}
          </div>
        }
      >
        <div data-testid="machine-diff-tools" className="flex min-w-0 flex-col pb-1">
          {installed.length === 0 && acpAgents.length === 0 ? (
            <p className="m-0 px-4 pb-3 text-ui text-content-secondary">{t('暂无 Agent 工具')}</p>
          ) : (
            <>
              {installed.map((entry) => (
                <ResourceRow
                  key={entry.runtime}
                  data-testid={`runner-runtime-${entry.runtime}`}
                  className="min-h-12 gap-3"
                >
                  <RuntimeBrandIcon runtime={entry.runtime} size={16} />
                  <RowText>
                    <RowTitle>{harnessLabel(entry)}</RowTitle>
                    <RowDesc>{installStatusLabel(entry, t)}</RowDesc>
                  </RowText>
                  <RowMeta>{authStatusLabel(entry, t)}</RowMeta>
                </ResourceRow>
              ))}
              {acpAgents.map((agent) => (
                <ResourceRow
                  key={agent.id}
                  data-testid={`runner-acp-agent-${agent.id}`}
                  className="min-h-12 gap-3"
                >
                  <RuntimeBrandIcon runtime="acp" size={16} />
                  <RowText>
                    <RowTitle>{agent.name}</RowTitle>
                    <RowDesc>{t('ACP 代理')}</RowDesc>
                  </RowText>
                  <RowMeta>{agent.status === 'available' ? t('可用') : t('不可用')}</RowMeta>
                  {online && (
                    <IconTooltip
                      label={t('移除 ACP 代理 {name}', { name: agent.name })}
                      trigger={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          data-testid={`runner-acp-remove-${agent.id}`}
                          className="pointer-coarse:size-11"
                          disabled={removeAcpMutation.isPending}
                          onClick={() => removeAcp(agent.id)}
                        />
                      }
                    >
                      <Trash2 aria-hidden strokeWidth={1.75} />
                    </IconTooltip>
                  )}
                </ResourceRow>
              ))}
            </>
          )}
        </div>
      </SettingsPanel>
      <AgentToolCatalogDialog
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        machines={machines}
        scope={machine}
      />
    </div>
  );
}
