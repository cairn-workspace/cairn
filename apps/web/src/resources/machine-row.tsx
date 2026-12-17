import {
  driftedHarnesses,
  type HarnessDriftEntry,
  type MachineCapabilities,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  runnerNeedsUpdate,
  runnerOutOfWindow,
} from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, Ellipsis } from 'lucide-react';
import { useState } from 'react';
import { useApiMutations, useCheckRuntimeUpdates } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useAlignMachineRuntimes } from '../api/runner-runtimes.js';
import { relativeTime } from '../board/rel-time.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { Disclosure } from '../components/disclosure.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import {
  MachineName,
  machineDisplayName,
  machinePlatformLabel,
} from '../components/machine-label.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { RunnerRuntimesPanel } from './runner-runtimes-panel.js';

export interface RunnerUpdateSummary {
  text: string;
  tone: 'quiet' | 'error';
  testId: string;
  outOfWindow?: boolean;
}

export function runnerUpdateSummary(
  capabilities: MachineCapabilities | null | undefined,
  online: boolean,
  t: TFunc,
): RunnerUpdateSummary | null {
  if (!online) return null;
  const auto = capabilities?.runnerAutoUpdate;
  if (auto?.state === 'downloading') {
    return {
      text: auto.targetVersion
        ? t('正在自动更新到 {version}…', { version: auto.targetVersion })
        : t('正在自动更新…'),
      tone: 'quiet',
      testId: 'machine-auto-update',
    };
  }
  if (auto?.state === 'waiting-idle') {
    return {
      text: auto.targetVersion
        ? t('空闲后将自动更新到 {version}', { version: auto.targetVersion })
        : t('空闲后将自动更新'),
      tone: 'quiet',
      testId: 'machine-auto-update',
    };
  }
  if (auto?.state === 'swapping') {
    return {
      text: auto.targetVersion
        ? t('正在重启到 {version}…', { version: auto.targetVersion })
        : t('正在重启…'),
      tone: 'quiet',
      testId: 'machine-auto-update',
    };
  }
  if (auto?.state === 'rolled-back') {
    return {
      text:
        auto.failedVersion && auto.restoredVersion
          ? t('{failed} 未能启动，已恢复到 {restored}', {
              failed: auto.failedVersion,
              restored: auto.restoredVersion,
            })
          : t('自动更新失败，已恢复旧版本'),
      tone: 'error',
      testId: 'machine-auto-update',
    };
  }
  if (!runnerNeedsUpdate(capabilities)) return null;
  const outOfWindow = runnerOutOfWindow(capabilities, MIN_SUPPORTED_RUNNER_PROTOCOL);
  return {
    text: outOfWindow ? t('更新 Cairn 后才能接新任务') : t('需要更新 Cairn'),
    tone: 'quiet',
    testId: 'machine-needs-update',
    ...(outOfWindow ? { outOfWindow: true } : {}),
  };
}

export interface RunnerDiskSummary {
  text: string;
  testId: string;
}

export function runnerDiskSummary(
  capabilities: MachineCapabilities | null | undefined,
  online: boolean,
  t: TFunc,
): RunnerDiskSummary | null {
  if (!online) return null;
  const disk = capabilities?.workspaceDisk;
  if (disk === undefined || !disk.blocked) return null;
  return {
    text: t('磁盘剩 {free} GB（下限 {floor} GB）：暂不接新任务，正在回收已完成任务的工作区', {
      free: Math.round(disk.freeMb / 1024),
      floor: Math.round(disk.floorMb / 1024),
    }),
    testId: 'machine-disk-blocked',
  };
}

export interface HarnessAlignmentDisplay {
  status: {
    testId: 'machine-harness-drift' | 'machine-harness-aligned';
    tone: 'error' | 'quiet';
    text: string;
  } | null;
  retryAlignLabel: string | null;
}

export function harnessAlignmentDisplay(
  harnessDrift: readonly HarnessDriftEntry[] | null | undefined,
  online: boolean,
  t: TFunc,
): HarnessAlignmentDisplay {
  if (!online || !harnessDrift || harnessDrift.length === 0) {
    return { status: null, retryAlignLabel: null };
  }
  const driftItems = driftedHarnesses(harnessDrift);
  if (driftItems.length > 0) {
    return {
      status: {
        testId: 'machine-harness-drift',
        tone: 'error',
        text: t('与服务器不一致：{diff}', {
          diff: driftItems
            .map((item) =>
              item.reportedVersion
                ? `${item.runtime} ${item.reportedVersion} → ${item.desiredVersion}`
                : `${item.runtime} ${item.desiredVersion}`,
            )
            .join('、'),
        }),
      },
      retryAlignLabel: t('重试对齐'),
    };
  }
  return {
    status: {
      testId: 'machine-harness-aligned',
      tone: 'quiet',
      text: t('与服务器一致'),
    },
    retryAlignLabel: null,
  };
}

export function MachineRowView({
  machine,
  machines,
  isDefault,
  highlighted = false,
}: {
  machine: MachineRow;
  machines: MachineRow[];
  isDefault: boolean;
  highlighted?: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const checkRuntimeUpdates = useCheckRuntimeUpdates(teamId);
  const alignMachineRuntimes = useAlignMachineRuntimes(teamId);
  const machineId = machine.id ?? '';
  const online = machine.online !== false;
  const updateSummary = runnerUpdateSummary(machine.capabilities, online, t);
  const diskSummary = runnerDiskSummary(machine.capabilities, online, t);
  const alignment = harnessAlignmentDisplay(machine.harnessDrift, online, t);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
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

  const checkUpdates = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    checkRuntimeUpdates.mutate(
      { machineId },
      {
        onSuccess: () => toastSuccess(t('已让这台执行机立即检查运行环境更新。')),
        onError: (error) =>
          toastError(t('检查运行环境更新未能启动，请检查执行机连接后重试。'), error),
      },
    );
  };

  const makeDefault = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchMachine.mutate(
      { id: machineId, body: { isDefault: true } },
      { onError: (error) => toastError(t('设为默认执行机失败，请重试。'), error) },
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

  const remove = () => {
    if (mutations.deleteMachine.isPending) return;
    if (!live) {
      setConfirmOpen(false);
      blockDemoWrite();
      return;
    }
    mutations.deleteMachine.mutate(machineId, {
      onSuccess: () => setConfirmOpen(false),
      onError: (error) => toastError(t('删除执行机失败，请重试。'), error),
    });
  };

  const osName = machinePlatformLabel(machine);
  const hw = machine.capabilities?.hardware;
  const specItems: string[] = [
    ...(machine.cliVersion !== undefined
      ? [t('CLI 版本 v{version}', { version: machine.cliVersion })]
      : []),
    ...(hw?.cpuCores !== undefined ? [t('{cores} 核', { cores: hw.cpuCores })] : []),
    ...(hw?.memoryTotalMb !== undefined && hw.memoryTotalMb > 0
      ? [t('{mem} GB 内存', { mem: Math.max(1, Math.round(hw.memoryTotalMb / 1024)) })]
      : []),
    ...(hw?.diskFreeMb !== undefined
      ? [t('剩余磁盘 {disk} GB', { disk: Math.max(0, Math.round(hw.diskFreeMb / 1024)) })]
      : []),
  ];
  return (
    <div
      data-testid="machine-item"
      data-machine-id={machine.id}
      data-kind={machine.kind ?? 'remote'}
      aria-current={highlighted ? 'true' : undefined}
      data-match={highlighted ? '' : undefined}
      className={cn(
        'relative isolate flex min-w-0 flex-col',
        // The row a link lands on wears the settings search's landing band (V40), 4px in from the 12px card.
        highlighted &&
          'before:absolute before:inset-1 before:-z-10 before:rounded-(--radius-control) before:bg-(--spot-soft)',
      )}
    >
      <div className="flex min-w-0 items-center gap-3 px-3 py-2 pointer-coarse:pb-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5 text-ui font-medium text-foreground">
            <span data-testid="machine-item-name" className="min-w-0 wrap-anywhere">
              <MachineName machine={machine} all={machines} />
            </span>
            {isDefault && (
              <Badge
                variant="outline"
                data-testid="machine-default"
                className="flex-none font-normal"
              >
                {t('默认')}
              </Badge>
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui">
            <span data-testid="machine-os" className="whitespace-nowrap text-content-secondary">
              {osName ?? t('系统未知')}
            </span>
            {machine.hostname !== undefined && machine.hostname !== machine.name && (
              <>
                <span aria-hidden className="text-content-faint">
                  ·
                </span>
                <span
                  data-testid="machine-hostname"
                  className="min-w-0 truncate text-content-secondary"
                >
                  {machine.hostname}
                </span>
              </>
            )}
            <span aria-hidden className="text-content-faint">
              ·
            </span>
            <span
              aria-hidden
              className={cn(
                'grow-light size-1.5 flex-none rounded-full',
                online ? 'bg-running' : 'bg-content-faint',
              )}
            />
            <span
              data-testid="machine-item-status"
              className="whitespace-nowrap text-content-secondary"
            >
              {online ? t('在线') : t('离线')}
            </span>
            {updateSummary !== null && (
              <>
                <span aria-hidden className="text-content-faint">
                  ·
                </span>
                <span
                  data-testid={updateSummary.testId}
                  data-out-of-window={updateSummary.outOfWindow || undefined}
                  className={cn(
                    'whitespace-nowrap',
                    updateSummary.tone === 'error'
                      ? 'text-tint-fail-ink'
                      : 'text-content-secondary',
                  )}
                >
                  {updateSummary.text}
                </span>
              </>
            )}
            {diskSummary !== null && (
              <>
                <span aria-hidden className="text-content-faint">
                  ·
                </span>
                <span
                  data-testid={diskSummary.testId}
                  className="whitespace-nowrap text-tint-fail-ink"
                >
                  {diskSummary.text}
                </span>
              </>
            )}
            {alignment.status !== null && (
              <>
                <span aria-hidden className="text-content-faint">
                  ·
                </span>
                <span
                  data-testid={alignment.status.testId}
                  className={cn(
                    'whitespace-nowrap',
                    alignment.status.tone === 'error'
                      ? 'text-tint-fail-ink'
                      : 'text-content-secondary',
                  )}
                >
                  {alignment.status.text}
                </span>
              </>
            )}
          </div>
          {specItems.length > 0 && (
            <div data-testid="machine-specs" className="truncate text-ui text-content-secondary">
              {specItems.join(' · ')}
            </div>
          )}
          {syncHealth !== null && (
            <div
              data-testid="machine-sync-health"
              className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-caption text-content-secondary"
            >
              <span>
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
          )}
        </div>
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
        <DropdownMenu>
          <IconTooltip
            label={t('{name} 的菜单', { name: machineDisplayName(machine) })}
            trigger={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    data-testid="machine-menu"
                    className="hover:bg-transparent pointer-coarse:-mr-2 pointer-coarse:size-11 dark:hover:bg-transparent"
                  />
                }
              />
            }
          >
            <Ellipsis aria-hidden strokeWidth={1.75} />
          </IconTooltip>
          <KeyedMenuContent side="bottom" align="end" sideOffset={4} className="w-auto min-w-40">
            <KeyedMenuItem
              shortcut="F"
              data-testid="machine-menu-default"
              disabled={isDefault || machine.id == null || mutations.patchMachine.isPending}
              onClick={makeDefault}
            >
              {isDefault ? t('已是默认执行机') : t('设为默认执行机')}
            </KeyedMenuItem>
            <KeyedMenuItem
              shortcut="U"
              data-testid="machine-menu-check-updates"
              disabled={!online || machine.id == null || checkRuntimeUpdates.isPending}
              reason={online ? undefined : t('离线')}
              onClick={checkUpdates}
            >
              {t('检查更新')}
            </KeyedMenuItem>
            <KeyedMenuItem
              shortcut="D"
              confirms
              data-testid="machine-menu-delete"
              disabled={machine.id == null || mutations.deleteMachine.isPending}
              title={t('删除后，这台执行机要重新注册才能再接任务')}
              onClick={() => setConfirmOpen(true)}
            >
              {t('删除执行机')}
            </KeyedMenuItem>
          </KeyedMenuContent>
        </DropdownMenu>
      </div>
      {syncHealth !== null && syncIssueCount > 0 && (
        <Disclosure open={syncOpen}>
          <div
            data-testid="machine-sync-issues-detail"
            className="flex flex-col gap-2 px-3 pb-2 text-caption"
          >
            {syncHealth.warnings.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="font-medium text-content-secondary">{t('同步告警')}</span>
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
                  <span className="font-medium text-content-secondary">{t('失效软链')}</span>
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
                        !online || machine.id == null || mutations.cleanBrokenSymlinks.isPending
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
      <RunnerRuntimesPanel machine={machine} online={online} />
      <DeleteConfirm
        open={confirmOpen}
        busy={mutations.deleteMachine.isPending}
        title={t('删除执行机？')}
        name={<MachineName machine={machine} all={machines} />}
        consequence={t('此操作不可撤销。')}
        ariaLabel={t('删除执行机')}
        onClose={() => {
          if (!mutations.deleteMachine.isPending) setConfirmOpen(false);
        }}
        onConfirm={remove}
      />
    </div>
  );
}
