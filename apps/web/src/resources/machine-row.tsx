import {
  type MachineCapabilities,
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  runnerNeedsUpdate,
  runnerOutOfWindow,
} from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useApiMutations, useCheckRuntimeUpdates } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useAlignMachineRuntimes } from '../api/runner-runtimes.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { MachineName, machinePlatformLabel } from '../components/machine-label.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { alignmentLabel, machineAlignment } from './machine-alignment.js';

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

export function RetryAlignButton({ machine }: { machine: MachineRow }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const alignMachineRuntimes = useAlignMachineRuntimes(teamId);
  const retry = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    alignMachineRuntimes.mutate(
      { machineId: machine.id ?? '' },
      {
        onSuccess: () => toastSuccess(t('已让这台执行机按服务器版本对齐。')),
        onError: (error) => toastError(t('触发对齐失败，请检查执行机连接后重试。'), error),
      },
    );
  };
  return (
    <Button
      variant="secondary"
      size="sm"
      data-testid="machine-retry-align"
      className="flex-none pointer-coarse:h-11"
      disabled={machine.id == null || alignMachineRuntimes.isPending}
      onClick={retry}
    >
      {t('重试对齐')}
    </Button>
  );
}

export function MachineRowView({
  machine,
  machines,
  isDefault,
  highlighted = false,
  now,
  onOpenDetail,
}: {
  machine: MachineRow;
  machines: MachineRow[];
  isDefault: boolean;
  highlighted?: boolean;
  now: number;
  onOpenDetail: (machineId: string) => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const checkRuntimeUpdates = useCheckRuntimeUpdates(teamId);
  const machineId = machine.id ?? '';
  const online = machine.online !== false;
  const updateSummary = runnerUpdateSummary(machine.capabilities, online, t);
  const diskSummary = runnerDiskSummary(machine.capabilities, online, t);
  const alignment = machineAlignment(machine, now);
  const alignmentText =
    alignment.phase === 'aligning' || alignment.phase === 'stalled'
      ? alignmentLabel(alignment, t)
      : null;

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
  const metaParts: Array<{ key: string; node: ReactNode; narrowHidden?: boolean }> = [
    {
      key: 'os',
      node: (
        <span data-testid="machine-os" className="whitespace-nowrap">
          {osName ?? t('系统未知')}
        </span>
      ),
    },
    ...(machine.hostname !== undefined && machine.hostname !== machine.name
      ? [
          {
            key: 'host',
            narrowHidden: true,
            node: (
              <span data-testid="machine-hostname" className="min-w-0 truncate">
                {machine.hostname}
              </span>
            ),
          },
        ]
      : []),
    {
      key: 'status',
      node: (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span
            aria-hidden
            className={cn(
              'grow-light size-1.5 flex-none rounded-full',
              online ? 'bg-running' : 'bg-content-faint',
            )}
          />
          <span data-testid="machine-item-status">{online ? t('在线') : t('离线')}</span>
        </span>
      ),
    },
    ...(updateSummary !== null
      ? [
          {
            key: 'update',
            node: (
              <span
                data-testid={updateSummary.testId}
                data-out-of-window={updateSummary.outOfWindow || undefined}
                className={cn(
                  'whitespace-nowrap',
                  updateSummary.tone === 'error' && 'text-tint-fail-ink',
                )}
              >
                {updateSummary.text}
              </span>
            ),
          },
        ]
      : []),
    ...(diskSummary !== null
      ? [
          {
            key: 'disk',
            node: (
              <span data-testid={diskSummary.testId} className="text-tint-fail-ink">
                {diskSummary.text}
              </span>
            ),
          },
        ]
      : []),
    ...(alignmentText !== null
      ? [
          {
            key: 'alignment',
            node: (
              <span
                data-testid="machine-alignment"
                data-phase={alignment.phase}
                className={cn(
                  'whitespace-nowrap',
                  alignment.phase === 'stalled' && 'text-tint-fail-ink',
                )}
              >
                {alignmentText}
              </span>
            ),
          },
        ]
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
      <div className="flex min-h-14 min-w-0 items-center gap-2 px-4 py-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2 text-ui font-medium text-foreground">
            <span data-testid="machine-item-name" className="min-w-0 truncate">
              <MachineName machine={machine} all={machines} />
            </span>
            {isDefault && (
              <span
                data-testid="machine-default"
                className="flex-none text-caption font-normal text-content-secondary"
              >
                {t('默认')}
              </span>
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui text-content-secondary">
            {metaParts.map((part, index) => (
              <span
                key={part.key}
                className={cn(
                  'inline-flex min-w-0 items-center gap-x-1.5',
                  part.narrowHidden === true && 'max-sm:hidden',
                )}
              >
                {index > 0 && (
                  <span aria-hidden className="text-content-faint">
                    ·
                  </span>
                )}
                {part.node}
              </span>
            ))}
          </div>
        </div>
        {alignment.phase === 'stalled' && <RetryAlignButton machine={machine} />}
        {machine.id != null && (
          <IconTooltip
            label={t('查看 {name} 的详情', { name: machine.name })}
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid="machine-open-diff"
                className="hover:bg-transparent pointer-coarse:size-11 dark:hover:bg-transparent"
                onClick={() => onOpenDetail(machine.id as string)}
              />
            }
          >
            <ChevronRight aria-hidden strokeWidth={1.75} />
          </IconTooltip>
        )}
        <DropdownMenu>
          <IconTooltip
            label={t('{name} 的菜单', { name: machine.name })}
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
