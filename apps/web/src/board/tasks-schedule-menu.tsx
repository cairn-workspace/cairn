import { ArrowUpRight, Ellipsis, Pause, Pencil, Play, RotateCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { scheduleTitle, scheduleViewState, toWireSchedule } from '../schedules/schedule-model.js';
import type { ScheduleRecord } from '../types/records.js';
import { STATUS_WORDS } from './status-words.js';

export function scheduleRunBlockedBy(
  schedule: ScheduleRecord,
  now: number,
  t: TFunc,
): string | undefined {
  const state = scheduleViewState(toWireSchedule(schedule));
  const enabled = schedule.enabled ?? true;
  const phase = schedule.todo?.phase;
  const running = phase === 'planning' || phase === 'building';
  const queued =
    phase === 'queued' || (enabled && schedule.nextRunAt != null && schedule.nextRunAt <= now);
  return state === 'finished'
    ? t('已结束')
    : !enabled
      ? t('已暂停')
      : running
        ? t(STATUS_WORDS.running)
        : queued
          ? t(STATUS_WORDS.queued)
          : undefined;
}

export function ScheduleQuickRunButton({
  schedule,
  now,
}: {
  schedule: ScheduleRecord;
  now: number;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [open, setOpen] = useState(false);
  const title = scheduleTitle(schedule);
  const blockedBy = scheduleRunBlockedBy(schedule, now, t);
  const disabled = blockedBy !== undefined || mutations.runSchedule.isPending;

  const confirmRun = () => {
    if (!live) {
      setOpen(false);
      blockDemoWrite();
      return;
    }
    mutations.runSchedule.mutate(schedule.id, {
      onSuccess: () => {
        setOpen(false);
        toastSuccess(t('已排上立即运行。'));
      },
      onError: (error) => toastError(t('运行请求未送出，请重试。'), error),
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next || !disabled) setOpen(next);
      }}
    >
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="schedule-quick-run"
                  disabled={disabled}
                  aria-label={t('立即运行 {title}', { title })}
                  className="size-6 text-content-secondary hover:text-foreground pointer-coarse:size-11"
                />
              }
            />
          }
        >
          <Play aria-hidden />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={8}>
          {t('立即运行')}
        </TooltipContent>
      </Tooltip>
      <PopoverContent align="end" sideOffset={6} className="w-64 p-3">
        <p className="m-0 text-ui text-foreground">{t('确认立即运行「{title}」？', { title })}</p>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
            {t('取消')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="schedule-quick-run-confirm"
            disabled={mutations.runSchedule.isPending}
            onClick={confirmRun}
          >
            {t('确认运行')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ScheduleRowMenu({
  schedule,
  now,
  onEdit,
  onOpenTask,
  active = true,
}: {
  schedule: ScheduleRecord;
  now: number;
  onEdit: () => void;
  onOpenTask?: (() => void) | undefined;
  active?: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const title = scheduleTitle(schedule);
  const state = scheduleViewState(toWireSchedule(schedule));
  const enabled = schedule.enabled ?? true;
  const runBlockedBy = scheduleRunBlockedBy(schedule, now, t);
  const guarded = (action: () => void) => () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    action();
  };
  const setEnabled = guarded(() =>
    mutations.patchSchedule.mutate(
      { id: schedule.id, body: { enabled: !enabled } },
      {
        onSuccess: () => toastSuccess(enabled ? t('定时已暂停。') : t('定时已恢复。')),
        onError: (error) => toastError(t('定时未能更新，请重试。'), error),
      },
    ),
  );
  const runNow = guarded(() =>
    mutations.runSchedule.mutate(schedule.id, {
      onSuccess: () => toastSuccess(t('已排上立即运行。')),
      onError: (error) => toastError(t('运行请求未送出，请重试。'), error),
    }),
  );
  const remove = () => {
    if (mutations.deleteSchedule.isPending) return;
    if (!live) {
      setConfirmingDelete(false);
      blockDemoWrite();
      return;
    }
    mutations.deleteSchedule.mutate(schedule.id, {
      onError: (error) => toastError(t('删除定时失败，请重试。'), error),
      onSettled: () => setConfirmingDelete(false),
    });
  };
  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-testid="schedule-row-menu-button"
                    className="size-6 text-content-secondary pointer-coarse:size-11"
                    aria-label={t('{title} 的定时菜单', { title })}
                  />
                }
              />
            }
          >
            <Ellipsis />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8}>
            {t('更多')}
          </TooltipContent>
        </Tooltip>
        <KeyedMenuContent
          align="end"
          sideOffset={4}
          aria-label={t('更多')}
          className="w-auto min-w-40"
        >
          {onOpenTask !== undefined && (
            <KeyedMenuItem shortcut="O" data-action="open" onClick={onOpenTask}>
              <ArrowUpRight />
              {t('打开任务')}
            </KeyedMenuItem>
          )}
          <KeyedMenuItem
            shortcut="N"
            data-action="run"
            disabled={runBlockedBy !== undefined}
            reason={runBlockedBy}
            onClick={runNow}
          >
            <Play />
            {t('立即运行')}
          </KeyedMenuItem>
          {state !== 'finished' && (
            <KeyedMenuItem
              shortcut="P"
              data-action="toggle"
              disabled={!enabled && schedule.todo?.phase === 'closed'}
              reason={t('任务已关闭')}
              onClick={setEnabled}
            >
              {enabled ? <Pause /> : <RotateCw />}
              {enabled ? t('暂停定时') : t('恢复定时')}
            </KeyedMenuItem>
          )}
          <KeyedMenuItem shortcut="E" data-action="edit" onClick={onEdit}>
            <Pencil />
            {t('编辑')}
          </KeyedMenuItem>
          <DropdownMenuSeparator />
          <KeyedMenuItem
            shortcut="D"
            confirms
            variant="destructive"
            data-action="delete"
            onClick={() => setConfirmingDelete(true)}
          >
            <Trash2 />
            {t('删除')}
          </KeyedMenuItem>
        </KeyedMenuContent>
      </DropdownMenu>
      <DeleteConfirm
        open={active && confirmingDelete}
        busy={mutations.deleteSchedule.isPending}
        title={t('删除定时？')}
        name={title}
        consequence={t('此操作不可撤销。')}
        ariaLabel={t('删除定时')}
        onClose={() => {
          if (!mutations.deleteSchedule.isPending) setConfirmingDelete(false);
        }}
        onConfirm={remove}
      />
    </>
  );
}
