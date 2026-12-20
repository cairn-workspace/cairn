import type { MachineCapabilities } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useAlignMachineRuntimes } from '../api/runner-runtimes.js';
import { relativeTime } from '../board/rel-time.js';
import { BackButton } from '../components/back-button.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { Disclosure } from '../components/disclosure.js';
import { MachineIcon, MachineName, machinePlatformLabel } from '../components/machine-label.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import type { MachineRow } from '../types/records.js';
import {
  autoDispatchActionLabel,
  harnessAlignmentDisplay,
  MachineDeleteConfirm,
  runnerDataDisk,
  runnerDiskSummary,
  runnerUpdateSummary,
  useMachineActions,
} from './machine-row.js';
import { RunnerRuntimesPanel } from './runner-runtimes-panel.js';

export function MachineDetailView({
  machine,
  machines,
  isDefault,
  onBack,
  onDeleted,
}: {
  machine: MachineRow;
  machines: MachineRow[];
  isDefault: boolean;
  onBack: () => void;
  onDeleted?: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const alignMachineRuntimes = useAlignMachineRuntimes(teamId);

  const [syncOpen, setSyncOpen] = useState(false);

  const machineId = machine.id ?? '';
  const {
    confirmOpen,
    setConfirmOpen,
    checkUpdates,
    makeDefault,
    setAcceptsAutoDispatch,
    remove,
    isCheckingUpdates,
    isPatching,
    isDeleting,
  } = useMachineActions({ machineId, onDeleted });
  const acceptsAutoDispatch = machine.acceptsAutoDispatch !== false;
  const online = machine.online !== false;
  const capabilities = machine.capabilities as MachineCapabilities | null | undefined;
  const updateSummary = runnerUpdateSummary(capabilities, online, t);
  const diskSummary = runnerDiskSummary(capabilities, online, t);
  const dataDisk = runnerDataDisk(capabilities, t);
  const alignment = harnessAlignmentDisplay(machine.harnessDrift, online, t);
  const syncHealth = machine.syncHealth ?? null;
  const syncIssueCount =
    syncHealth === null ? 0 : syncHealth.warnings.length + syncHealth.brokenSymlinks.length;

  const alignRuntimes = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    alignMachineRuntimes.mutate(
      { machineId },
      {
        onSuccess: () => toastSuccess(t('已让这台执行机按服务器版本对齐。')),
        onError: (error) => toastError(t('触发对齐失败，请检查执行机连接后重试。'), error),
      },
    );
  };

  const cleanBrokenSymlinksNow = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.cleanBrokenSymlinks.mutate(
      { machineId },
      {
        onSuccess: () => toastSuccess(t('已发送清理指令，稍候刷新结果')),
        onError: (error) => toastError(t('清理失效软链失败，请重试。'), error),
      },
    );
  };

  const osName = machinePlatformLabel(machine);
  const hw = capabilities?.hardware;
  const specItems: string[] = [
    ...(hw?.cpuCores !== undefined ? [t('{cores} 核', { cores: hw.cpuCores })] : []),
    ...(hw?.memoryTotalMb !== undefined && hw.memoryTotalMb > 0
      ? [t('{mem} GB 内存', { mem: Math.max(1, Math.round(hw.memoryTotalMb / 1024)) })]
      : []),
  ];

  const hasSystemContent =
    specItems.length > 0 ||
    dataDisk !== null ||
    updateSummary !== null ||
    diskSummary !== null ||
    alignment.status !== null ||
    syncHealth !== null;

  return (
    <div
      data-testid="machine-detail"
      data-machine-id={machine.id}
      className="flex w-full min-w-0 flex-col gap-4"
    >
      <BackButton label={t('执行机')} onClick={onBack} testId="machine-detail-back" />

      <SettingsPanel>
        <div
          data-testid="machine-detail-hero"
          className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <MachineIcon machine={machine} online={online} showPresence className="size-10" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="m-0 min-w-0 truncate text-title font-medium text-foreground [&_*]:whitespace-nowrap">
                  <MachineName machine={machine} all={machines} showIcon={false} />
                </h2>
                {isDefault && (
                  <Badge variant="outline" data-testid="machine-default" className="font-normal">
                    {t('默认')}
                  </Badge>
                )}
                <Badge
                  variant={online ? 'outline' : 'secondary'}
                  data-testid="machine-detail-status"
                  className="font-normal text-content-secondary"
                >
                  {online ? t('在线') : t('离线')}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-ui text-content-secondary">
                <span data-testid="machine-os">{osName ?? t('系统未知')}</span>
                {machine.hostname !== undefined && machine.hostname !== machine.displayName && (
                  <span
                    data-testid="machine-hostname"
                    className="max-w-full truncate font-mono text-caption"
                  >
                    {machine.hostname}
                  </span>
                )}
                {machine.cliVersion !== undefined && (
                  <span className="tabular-nums">
                    {t('CLI 版本 v{version}', { version: machine.cliVersion })}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-none flex-wrap items-center gap-2 sm:flex-nowrap">
            {!isDefault && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="machine-detail-default"
                disabled={machine.id == null || isPatching}
                onClick={makeDefault}
              >
                {t('设为默认执行机')}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              data-testid="machine-detail-auto-dispatch"
              disabled={machine.id == null || isPatching}
              onClick={() => setAcceptsAutoDispatch(!acceptsAutoDispatch)}
            >
              {autoDispatchActionLabel(acceptsAutoDispatch, t)}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="machine-detail-check-updates"
              disabled={!online || machine.id == null || isCheckingUpdates}
              onClick={checkUpdates}
            >
              {t('检查更新')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="machine-detail-delete"
              className="text-tint-fail-ink hover:bg-tint-fail/15"
              disabled={machine.id == null || isDeleting}
              onClick={() => setConfirmOpen(true)}
            >
              {t('删除执行机')}
            </Button>
          </div>
        </div>
      </SettingsPanel>

      {hasSystemContent && (
        <SettingsPanel header={<h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('系统与同步')}</h2>}>
          <div className="flex min-w-0 flex-col">
            {specItems.length > 0 && (
              <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui">
                <span className="text-content-secondary">{t('硬件配置')}</span>
                <span data-testid="machine-specs" className="text-foreground tabular-nums">
                  {specItems.join(' · ')}
                </span>
              </div>
            )}
            {dataDisk !== null && (
              <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui">
                <span className="text-content-secondary">{t('数据磁盘')}</span>
                <span data-testid="machine-data-disk" className="text-foreground tabular-nums">
                  {dataDisk.space}
                </span>
              </div>
            )}
            {dataDisk?.location != null && (
              <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui">
                <span className="shrink-0 text-content-secondary">{t('数据位置')}</span>
                <span
                  data-testid="machine-data-location"
                  className="min-w-0 break-all text-right font-mono text-content-secondary"
                >
                  {dataDisk.location}
                </span>
              </div>
            )}
            {diskSummary !== null && (
              <div className="px-4 py-2.5 text-ui">
                <span data-testid={diskSummary.testId} className="text-tint-fail-ink">
                  {diskSummary.text}
                </span>
              </div>
            )}
            {updateSummary !== null && (
              <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-ui">
                <span className="text-content-secondary">{t('版本状态')}</span>
                <span
                  data-testid={updateSummary.testId}
                  data-out-of-window={updateSummary.outOfWindow || undefined}
                  className={
                    updateSummary.tone === 'error' ? 'text-tint-fail-ink' : 'text-content-secondary'
                  }
                >
                  {updateSummary.text}
                </span>
              </div>
            )}
            {alignment.status !== null && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-ui">
                <span className="text-content-secondary">{t('运行环境对齐')}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid={alignment.status.testId}
                    className={
                      alignment.status.tone === 'error'
                        ? 'text-tint-fail-ink'
                        : 'text-content-secondary'
                    }
                  >
                    {alignment.status.text}
                  </span>
                  {alignment.retryAlignLabel !== null && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="machine-align-btn"
                      disabled={machine.id == null || alignMachineRuntimes.isPending}
                      onClick={alignRuntimes}
                    >
                      {alignment.retryAlignLabel}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {syncHealth !== null && (
              <div className="flex flex-col gap-2 px-4 py-2.5">
                <div
                  data-testid="machine-sync-health"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-ui"
                >
                  <span className="text-content-secondary">{t('同步状态')}</span>
                  <div className="flex flex-wrap items-center gap-x-1.5 text-caption text-content-secondary">
                    <span className="tabular-nums">
                      {t('同步：{skills} 个技能 · {mcp} 个 MCP · {time}', {
                        skills: syncHealth.syncedSkillsCount,
                        mcp: syncHealth.syncedMcpCount,
                        time: relativeTime(syncHealth.syncedAt, Date.now(), t),
                      })}
                    </span>
                    {syncHealth.globalInstructionsStatus !== 'none' && (
                      <>
                        <span aria-hidden className="text-content-faint">
                          ·
                        </span>
                        <span
                          data-testid="machine-gi-status"
                          className={
                            syncHealth.globalInstructionsStatus === 'conflict'
                              ? 'text-tint-fail-ink'
                              : 'text-content-secondary'
                          }
                        >
                          {syncHealth.globalInstructionsStatus === 'conflict'
                            ? t('全局指令冲突')
                            : t('全局指令已同步')}
                        </span>
                      </>
                    )}
                    {syncIssueCount > 0 && (
                      <>
                        <span aria-hidden className="text-content-faint">
                          ·
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="machine-sync-issues-toggle"
                          aria-expanded={syncOpen}
                          className="h-auto px-1 py-0 text-caption font-normal text-(--accent-text)"
                          onClick={() => setSyncOpen((open) => !open)}
                        >
                          <span>{t('{count} 项告警或失效软链', { count: syncIssueCount })}</span>
                          <ChevronRight
                            aria-hidden
                            className={cn(
                              'size-3.5 transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                              syncOpen && 'rotate-90',
                            )}
                          />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {syncIssueCount > 0 && (
                  <Disclosure open={syncOpen}>
                    <div
                      data-testid="machine-sync-issues-detail"
                      className="flex flex-col gap-2 rounded-(--radius-control) bg-background/60 p-3 text-caption dark:bg-(--surface-2)"
                    >
                      {syncHealth.warnings.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <span className="font-medium text-content-secondary">
                            {t('同步告警')}
                          </span>
                          {syncHealth.warnings.map((w) => (
                            <span key={w} className="wrap-anywhere text-content-secondary">
                              {w}
                            </span>
                          ))}
                        </div>
                      )}
                      {syncHealth.brokenSymlinks.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-content-secondary">
                              {t('失效软链')}
                            </span>
                            <div className="flex items-center gap-2">
                              {!online && (
                                <span
                                  data-testid="machine-clean-broken-symlinks-offline"
                                  className="text-content-faint"
                                >
                                  {t('离线无法清理')}
                                </span>
                              )}
                              <Button
                                variant="secondary"
                                size="sm"
                                data-testid="machine-clean-broken-symlinks-btn"
                                disabled={
                                  !online ||
                                  machine.id == null ||
                                  mutations.cleanBrokenSymlinks.isPending
                                }
                                onClick={cleanBrokenSymlinksNow}
                              >
                                {t('清理失效软链')}
                              </Button>
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {syncHealth.brokenSymlinks.map((p) => (
                              <code key={p} className={CODE_PILL_CLS} title={p}>
                                {truncateMiddle(p, 48)}
                              </code>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </Disclosure>
                )}
              </div>
            )}
          </div>
        </SettingsPanel>
      )}

      <RunnerRuntimesPanel machine={machine} online={online} />

      <MachineDeleteConfirm
        open={confirmOpen}
        busy={isDeleting}
        machine={machine}
        machines={machines}
        onClose={() => setConfirmOpen(false)}
        onConfirm={remove}
      />
    </div>
  );
}
