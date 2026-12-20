import {
  acpProviderId,
  DOUBAO_ACP_AGENT_ID,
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
import { IconTooltip } from '../components/icon-tooltip.js';
import { MachineIcon, MachineName, machinePlatformLabel } from '../components/machine-label.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { SourceMark } from '../components/model-identity.js';
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import type { MachineRow } from '../types/records.js';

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

const gigabytes = (mb: number) => Math.max(0, Math.round(mb / 1024));

export function runnerDiskSummary(
  capabilities: MachineCapabilities | null | undefined,
  online: boolean,
  t: TFunc,
): RunnerDiskSummary | null {
  if (!online) return null;
  const disk = capabilities?.workspaceDisk;
  if (disk === undefined || !disk.blocked) return null;
  const figures = { free: gigabytes(disk.freeMb), floor: gigabytes(disk.floorMb) };
  return {
    text:
      disk.location === undefined
        ? t(
            '磁盘剩 {free} GB（下限 {floor} GB）：暂不接新任务，正在回收已完成任务的工作区',
            figures,
          )
        : t('{volume} 剩 {free} GB（下限 {floor} GB）：暂不接新任务，正在回收已完成任务的工作区', {
            volume: disk.location.volume,
            ...figures,
          }),
    testId: 'machine-disk-blocked',
  };
}

export interface RunnerDataDisk {
  space: string;
  location: string | null;
}

export function runnerDataDisk(
  capabilities: MachineCapabilities | null | undefined,
  t: TFunc,
): RunnerDataDisk | null {
  const disk = capabilities?.workspaceDisk;
  const freeMb = disk?.freeMb ?? capabilities?.hardware?.diskFreeMb;
  if (freeMb === undefined) return null;
  const location = disk?.location;
  if (location === undefined) {
    return { space: t('剩余 {free} GB', { free: gigabytes(freeMb) }), location: null };
  }
  return {
    space: t('{volume} 剩余 {free} GB，共 {total} GB', {
      volume: location.volume,
      free: gigabytes(freeMb),
      total: gigabytes(location.totalMb),
    }),
    location: location.path,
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

export function autoDispatchActionLabel(acceptsAutoDispatch: boolean, t: TFunc): string {
  return acceptsAutoDispatch ? t('暂停接自动任务') : t('恢复接自动任务');
}

export function useMachineActions({
  machineId,
  onDeleted,
}: {
  machineId: string;
  onDeleted?: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const checkRuntimeUpdates = useCheckRuntimeUpdates(teamId);
  const [confirmOpen, setConfirmOpen] = useState(false);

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

  const setAcceptsAutoDispatch = (on: boolean) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchMachine.mutate(
      { id: machineId, body: { acceptsAutoDispatch: on } },
      { onError: (error) => toastError(t('保存失败，请重试。'), error) },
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
      onSuccess: () => {
        setConfirmOpen(false);
        onDeleted?.();
      },
      onError: (error) => toastError(t('删除执行机失败，请重试。'), error),
    });
  };

  return {
    confirmOpen,
    setConfirmOpen,
    checkUpdates,
    makeDefault,
    setAcceptsAutoDispatch,
    remove,
    isCheckingUpdates: checkRuntimeUpdates.isPending,
    isPatching: mutations.patchMachine.isPending,
    isDeleting: mutations.deleteMachine.isPending,
  };
}

export function MachineDeleteConfirm({
  open,
  busy,
  machine,
  machines,
  onClose,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  machine: MachineRow;
  machines: MachineRow[];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <DeleteConfirm
      open={open}
      busy={busy}
      title={t('删除执行机？')}
      name={<MachineName machine={machine} all={machines} />}
      consequence={t('此操作不可撤销。')}
      ariaLabel={t('删除执行机')}
      onClose={() => {
        if (!busy) onClose();
      }}
      onConfirm={onConfirm}
    />
  );
}

export function MachineRowView({
  machine,
  machines,
  isDefault,
  highlighted = false,
  onOpen,
}: {
  machine: MachineRow;
  machines: MachineRow[];
  isDefault: boolean;
  highlighted?: boolean;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const machineId = machine.id ?? '';
  const online = machine.online !== false;
  const capabilities = machine.capabilities as MachineCapabilities | null | undefined;
  const updateSummary = runnerUpdateSummary(capabilities, online, t);
  const diskSummary = runnerDiskSummary(capabilities, online, t);
  const alignment = harnessAlignmentDisplay(machine.harnessDrift, online, t);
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
  } = useMachineActions({ machineId });
  const acceptsAutoDispatch = machine.acceptsAutoDispatch !== false;

  const syncHealth = machine.syncHealth ?? null;
  const syncIssueCount =
    syncHealth === null ? 0 : syncHealth.warnings.length + syncHealth.brokenSymlinks.length;
  const hasSyncAnomaly =
    syncHealth !== null &&
    (syncHealth.globalInstructionsStatus === 'conflict' || syncIssueCount > 0);

  const installedRuntimes = (capabilities?.runtimes ?? []).filter(
    (entry) => entry.installState === 'available',
  );
  const agents = capabilities?.acp?.agents ?? [];
  const acpCount = agents.length;
  const doubao = agents.find((agent) => agent.id === DOUBAO_ACP_AGENT_ID);

  const osName = machinePlatformLabel(machine);
  const hw = capabilities?.hardware;
  const compactSpecs: string[] = [
    ...(hw?.cpuCores !== undefined ? [t('{cores} 核', { cores: hw.cpuCores })] : []),
    ...(hw?.memoryTotalMb !== undefined && hw.memoryTotalMb > 0
      ? [t('{mem} GB 内存', { mem: Math.max(1, Math.round(hw.memoryTotalMb / 1024)) })]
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
        highlighted &&
          'before:absolute before:inset-1 before:-z-10 before:rounded-(--radius-control) before:bg-(--spot-soft)',
      )}
    >
      <div className="flex min-w-0 items-center gap-1 px-2 py-1">
        <button
          type="button"
          data-testid="machine-item-open"
          onClick={onOpen}
          className="flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-(--radius-control) px-2 py-2 text-left transition-colors hover:bg-(--menu-hover) pointer-coarse:min-h-14"
        >
          <MachineIcon machine={machine} online={online} showPresence className="size-8" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex h-5 min-w-0 items-center gap-1.5 overflow-hidden">
              <span
                data-testid="machine-item-name"
                className="min-w-0 truncate text-ui font-medium text-foreground [&_*]:whitespace-nowrap"
              >
                <MachineName machine={machine} all={machines} showIcon={false} />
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
              {!acceptsAutoDispatch && (
                <Badge
                  variant="outline"
                  data-testid="machine-item-no-auto-dispatch"
                  className="flex-none font-normal text-content-secondary"
                >
                  {t('不接自动任务')}
                </Badge>
              )}
              {!online && (
                <Badge
                  variant="secondary"
                  data-testid="machine-item-status"
                  className="flex-none font-normal text-content-secondary"
                >
                  {t('离线')}
                </Badge>
              )}
              {diskSummary !== null && (
                <Badge variant="destructive" data-testid={diskSummary.testId} className="flex-none">
                  {t('磁盘不足')}
                </Badge>
              )}
              {alignment.status?.tone === 'error' && (
                <Badge
                  variant="destructive"
                  data-testid={alignment.status.testId}
                  className="flex-none"
                >
                  {t('版本待对齐')}
                </Badge>
              )}
              {hasSyncAnomaly && (
                <Badge
                  variant="destructive"
                  data-testid="machine-sync-anomaly"
                  className="flex-none"
                >
                  {t('需要处理')}
                </Badge>
              )}
              {updateSummary?.tone === 'error' && (
                <Badge
                  variant="destructive"
                  data-testid={updateSummary.testId}
                  className="flex-none"
                >
                  {t('更新失败')}
                </Badge>
              )}
              {updateSummary?.tone === 'quiet' && (
                <Badge
                  variant="outline"
                  data-testid={updateSummary.testId}
                  data-out-of-window={updateSummary.outOfWindow || undefined}
                  className="flex-none font-normal text-content-secondary"
                >
                  {t('可更新')}
                </Badge>
              )}
            </div>
            <div className="flex h-4 min-w-0 items-center gap-1.5 overflow-hidden text-caption whitespace-nowrap text-content-secondary">
              <span data-testid="machine-os" className="flex-none">
                {osName ?? t('系统未知')}
              </span>
              {compactSpecs.length > 0 && (
                <>
                  <span aria-hidden className="flex-none text-content-faint">
                    ·
                  </span>
                  <span className="min-w-0 truncate">{compactSpecs.join(' · ')}</span>
                </>
              )}
            </div>
          </div>
          {(installedRuntimes.length > 0 || acpCount > 0) && (
            <div
              data-testid="machine-runtime-icons"
              className="hidden flex-none items-center gap-1 sm:flex"
            >
              {installedRuntimes.slice(0, 4).map((entry) => (
                <span
                  key={entry.runtime}
                  title={entry.runtime}
                  className="inline-flex size-6 items-center justify-center rounded-(--radius-control) bg-background/70 dark:bg-(--surface-2)"
                >
                  <RuntimeBrandIcon runtime={entry.runtime} size={15} />
                </span>
              ))}
              {installedRuntimes.length > 4 && (
                <span className="px-0.5 text-caption tabular-nums text-content-secondary">
                  +{installedRuntimes.length - 4}
                </span>
              )}
              {acpCount > 0 && (
                <span
                  data-testid="machine-acp-count"
                  className="inline-flex items-center gap-1 rounded-full bg-background/70 px-1.5 py-0.5 text-caption tabular-nums text-content-secondary dark:bg-(--surface-2)"
                >
                  {doubao && <SourceMark provider={acpProviderId(doubao.id)} />}
                  {t('{count} 个 ACP', { count: acpCount })}
                </span>
              )}
            </div>
          )}
          <ChevronRight aria-hidden className="size-4 flex-none text-content-faint" />
        </button>
        <DropdownMenu>
          <IconTooltip
            label={t('{name} 的菜单', { name: machine.displayName })}
            trigger={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    data-testid="machine-menu"
                    className="hover:bg-transparent pointer-coarse:size-11 dark:hover:bg-transparent"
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
              disabled={isDefault || machine.id == null || isPatching}
              onClick={makeDefault}
            >
              {isDefault ? t('已是默认执行机') : t('设为默认执行机')}
            </KeyedMenuItem>
            <KeyedMenuItem
              shortcut="A"
              data-testid="machine-menu-auto-dispatch"
              disabled={machine.id == null || isPatching}
              onClick={() => setAcceptsAutoDispatch(!acceptsAutoDispatch)}
            >
              {autoDispatchActionLabel(acceptsAutoDispatch, t)}
            </KeyedMenuItem>
            <KeyedMenuItem
              shortcut="U"
              data-testid="machine-menu-check-updates"
              disabled={!online || machine.id == null || isCheckingUpdates}
              reason={online ? undefined : t('离线')}
              onClick={checkUpdates}
            >
              {t('检查更新')}
            </KeyedMenuItem>
            <KeyedMenuItem
              shortcut="D"
              confirms
              data-testid="machine-menu-delete"
              disabled={machine.id == null || isDeleting}
              title={t('删除后，这台执行机要重新注册才能再接任务')}
              onClick={() => setConfirmOpen(true)}
            >
              {t('删除执行机')}
            </KeyedMenuItem>
          </KeyedMenuContent>
        </DropdownMenu>
      </div>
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
