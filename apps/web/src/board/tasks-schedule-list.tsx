import { withCreatedSchedules, withoutClosed } from '@fixtures/deletions.js';
import { resolveScenario } from '@fixtures/scenario.js';
import { cn } from 'cn';
import { ChevronRight, Clock, Plus } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useSchedules } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { useI18n } from '../i18n/provider.js';
import {
  scheduleCadence,
  scheduleCountdown,
  scheduleNext,
  scheduleSummary,
  scheduleUnnamedCron,
} from '../pages/schedule-summary.js';
import {
  type ScheduleCandidate,
  ScheduleDialog,
  WebhookUrlRevealDialog,
} from '../schedules/schedule-dialog.js';
import {
  scheduleContextLabel,
  scheduleEnded,
  schedulePauseReason,
  scheduleTitle,
} from '../schedules/schedule-model.js';
import type { ScheduleRecord } from '../types/records.js';
import { TasksEmpty } from './tasks-empty.js';
import { ScheduleQuickRunButton, ScheduleRowMenu } from './tasks-schedule-menu.js';

function byNextRun(a: ScheduleRecord, b: ScheduleRecord): number {
  const key = (row: ScheduleRecord) =>
    row.enabled === false || !row.nextRunAt ? Number.POSITIVE_INFINITY : row.nextRunAt;
  return key(a) - key(b);
}

const ROW_ICON = 'flex size-7 flex-none items-center justify-center';
const SKELETON_BAR = 'animate-none rounded-(--radius-tile) bg-border';

function SchedulesSkeleton() {
  return (
    <div data-testid="schedules-skeleton" aria-hidden="true" className="flex flex-col gap-0.5">
      {[0.6, 0.45, 0.7].map((width) => (
        <div key={width} className="flex h-(--row-h) items-center gap-4 pr-2.5 pl-3">
          <Skeleton className={cn(SKELETON_BAR, 'size-4 rounded-(--radius-mark)')} />
          <Skeleton className={`h-3 ${SKELETON_BAR}`} style={{ width: `${width * 100}%` }} />
        </div>
      ))}
    </div>
  );
}

export function TasksScheduleList({
  projectId,
  now,
  candidates,
  candidatesQuery,
  active = true,
  onOpenThread,
}: {
  projectId: string | null;
  now: number;
  candidates: readonly ScheduleCandidate[];
  candidatesQuery: QueryLike | undefined;
  active?: boolean;
  onOpenThread?: ((id: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const { live } = useLiveData();
  const query = useSchedules(live);
  // The record the edit dialog shows stays set while the dialog closes, so its exit keeps its own title.
  const [editing, setEditing] = useState<ScheduleRecord | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [endedOpen, setEndedOpen] = useState(false);
  const [revealedWebhookUrl, setRevealedWebhookUrl] = useState<string | null>(null);
  const openEditor = (schedule: ScheduleRecord) => {
    setEditing(schedule);
    setEditOpen(true);
  };
  const fixture = resolveScenario(searchParams);
  const listed = withoutClosed(
    live ? (query.data ?? []) : withCreatedSchedules(fixture.schedules ?? []),
  ).filter((row) => projectId === null || row.projectId === projectId);
  const scheduled = new Set(
    listed.map((row) => row.todoId).filter((id): id is string => id !== null),
  );
  const editingDeleted =
    editOpen && editing !== null && !listed.some((row) => row.id === editing.id);
  const rows = (editingDeleted ? [...listed, editing] : listed).sort(byNextRun);
  const free = candidates.filter((candidate) => !scheduled.has(candidate.id));
  const current = rows.filter((row) => !scheduleEnded(row));
  const ended = rows.filter(scheduleEnded);
  const newSchedule = (empty: boolean) =>
    empty ? (
      <Button
        variant="secondary"
        size="sm"
        data-testid="schedule-new"
        onClick={() => setCreating(true)}
      >
        {t('新建定时')}
      </Button>
    ) : (
      <Button
        variant="ghost"
        data-testid="schedule-new"
        className="h-auto w-full justify-start gap-4 rounded-(--radius-tile) py-2 pl-2.5 text-left font-normal text-content-secondary"
        onClick={() => setCreating(true)}
      >
        <span className={ROW_ICON}>
          <Plus aria-hidden className="size-4 text-content-secondary" strokeWidth={1.75} />
        </span>
        {t('新建定时')}
      </Button>
    );
  const row = (schedule: ScheduleRecord) => {
    const deletedHere = editingDeleted && editing.id === schedule.id;
    const reason = schedule.enabled === false ? (schedule.pausedReason ?? null) : null;
    const cron = scheduleUnnamedCron(schedule, t);
    const titleText = scheduleTitle(schedule);
    const context = scheduleContextLabel(schedule);
    const contextPrefix = context !== null ? `${context} · ` : null;
    const cadence =
      cron === null ? (
        scheduleCadence(schedule, t)
      ) : (
        <>
          {t('自定义')} <code className="font-mono">{cron}</code>
        </>
      );
    const countdown = scheduleCountdown(schedule.nextRunAt, now, t);
    const countdownPrefix =
      countdown !== null ? (
        <span data-slot="schedule-countdown" className="tabular-nums text-foreground">
          {countdown}
          {' · '}
        </span>
      ) : null;
    const status = deletedHere ? (
      t('已删除')
    ) : reason !== null ? (
      <>
        {contextPrefix}
        {cadence} · {schedulePauseReason(reason, t)}
      </>
    ) : scheduleEnded(schedule) ? (
      <>
        {contextPrefix}
        {t(schedule.lastRunAt ? '已运行' : '停止前没有运行')}
      </>
    ) : schedule.enabled === false ? (
      <>
        {contextPrefix}
        {cadence} · {t('已暂停')}
      </>
    ) : cron === null ? (
      <>
        {contextPrefix}
        {countdownPrefix}
        {scheduleSummary(schedule, now, t)}
      </>
    ) : (
      <>
        {contextPrefix}
        {countdownPrefix}
        {cadence} · {scheduleNext(schedule, now, t)}
      </>
    );
    const targetTodoId = schedule.todoId ?? null;
    return (
      <div
        key={schedule.id}
        data-slot="schedule-row-frame"
        className="group/task relative rounded-(--radius-tile) hover:bg-(--menu-hover) has-aria-expanded:bg-(--menu-hover)"
      >
        <Button
          variant="ghost"
          data-slot="schedule-row"
          className="h-auto w-full items-center justify-start gap-4 rounded-(--radius-tile) py-2 pr-16 pl-2.5 text-left font-normal whitespace-normal hover:bg-transparent pointer-coarse:pr-24 dark:hover:bg-transparent"
          onClick={() => openEditor(schedule)}
        >
          <span className={ROW_ICON}>
            <Clock aria-hidden className="size-4 text-content-secondary" strokeWidth={1.75} />
          </span>
          <span className="flex min-h-7 min-w-0 flex-1 flex-col justify-center">
            <span className="truncate text-ui leading-5 text-foreground" title={titleText}>
              {titleText}
            </span>
            <span
              className="truncate text-ui leading-4.5 text-content-secondary tabular-nums"
              title={reason ?? undefined}
            >
              {status}
            </span>
          </span>
        </Button>
        {!deletedHere && (
          <div
            data-slot="schedule-row-menu"
            className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 group-focus-within/task:opacity-100 group-hover/task:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:right-0 pointer-coarse:opacity-100"
          >
            <ScheduleQuickRunButton schedule={schedule} now={now} />
            <ScheduleRowMenu
              schedule={schedule}
              now={now}
              onEdit={() => openEditor(schedule)}
              onOpenTask={
                onOpenThread !== undefined && targetTodoId !== null
                  ? () => onOpenThread(targetTodoId)
                  : undefined
              }
              active={active}
            />
          </div>
        )}
      </div>
    );
  };
  return (
    <>
      <QueryBoundary
        query={live ? query : undefined}
        isEmpty={rows.length === 0}
        active={active}
        loadingLabel={t('正在加载定时')}
        skeleton={<SchedulesSkeleton />}
        errorTitle={t('定时未能加载')}
        empty={<TasksEmpty title={t('暂无定时任务')} action={newSchedule(true)} />}
      >
        <div className="flex flex-col">
          <section
            data-testid="tasks-section"
            data-section="scheduled"
            className="flex flex-col gap-0.5"
          >
            {current.map(row)}
            {newSchedule(false)}
          </section>
          {ended.length > 0 && (
            <section data-testid="schedules-ended" className="mt-2 flex flex-col gap-0.5">
              <Button
                variant="ghost"
                aria-expanded={endedOpen}
                onClick={() => setEndedOpen((open) => !open)}
                className="h-8 justify-start gap-4 rounded-(--radius-tile) px-2.5 text-ui font-normal text-foreground aria-expanded:bg-transparent pointer-coarse:h-11 dark:aria-expanded:bg-transparent"
              >
                <span className={ROW_ICON}>
                  <ChevronRight
                    aria-hidden
                    className={`size-4 text-content-secondary transition-transform ${endedOpen ? 'rotate-90' : ''}`}
                  />
                </span>
                <span className="flex items-baseline gap-2">
                  {t('已结束')}
                  <span className="text-content-secondary tabular-nums">{ended.length}</span>
                </span>
              </Button>
              {endedOpen && ended.map(row)}
            </section>
          )}
        </div>
      </QueryBoundary>
      <ScheduleDialog
        schedule={null}
        candidates={free}
        candidatesQuery={candidatesQuery}
        now={now}
        open={active && creating}
        onOpenChange={setCreating}
        onWebhookUrl={setRevealedWebhookUrl}
      />
      <ScheduleDialog
        schedule={editing}
        deleted={editingDeleted}
        now={now}
        open={active && editOpen && editing !== null}
        onOpenChange={setEditOpen}
        onWebhookUrl={setRevealedWebhookUrl}
      />
      <WebhookUrlRevealDialog
        webhookUrl={active ? revealedWebhookUrl : null}
        onDone={() => setRevealedWebhookUrl(null)}
      />
    </>
  );
}
