import { conversationAppHref } from '@cairn/shared';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useApiMutations, useAutomationRuns } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { joinMeta, relativeTime } from '../board/rel-time.js';
import { useThreadHref } from '../board/thread-link.js';
import { useNarrow } from '../board/use-narrow.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { FilterPicker } from '../components/filter-picker.js';
import { FormActions, FormField, FormStack } from '../components/form-layout.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON } from '../components/ui/dialog-shell.js';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../components/ui/popover.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Textarea } from '../components/ui/textarea.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { ScheduleRecord } from '../fixtures/records.js';
import { scrollFadeClassName, useScrollFade } from '../hooks/use-scroll-fade.js';
import { useI18n } from '../i18n/provider.js';
import { describeError } from '../lib/error-copy.js';
import { scheduleWhen } from '../pages/schedule-summary.js';
import { ScheduleFields } from './schedule-fields.js';
import {
  cronHasFiveFields,
  isTriggerSchedule,
  scheduleBody,
  scheduleDraft,
  schedulePauseReason,
  scheduleTitle,
  scheduleViewState,
  toWireSchedule,
} from './schedule-model.js';

export interface ScheduleCandidate {
  id: string;
  title: string;
  projectId: string;
  place?: string;
}

const RUN_STATUS: Record<string, string> = {
  accepted: '已接受',
  completed: '成功',
  duplicate: '重复触发',
  failed: '失败',
  no_update: '无更新',
  paused_human_takeover: '已因人工接管暂停',
  paused_retry_cap: '已因连续失败暂停',
  skipped: '已跳过',
  skipped_expired: '已过期跳过',
  skipped_filter: '过滤未命中',
  skipped_precheck: '预检未通过',
  skipped_running: '仍在运行，已跳过',
  started: '运行中',
  stopped: '已停止',
  timed_out: '等待超时',
};

const SCHEDULE_VALIDATION_KEYS: Record<string, true> = {
  'Cron 需要 5 段：分 时 日 月 周。': true,
  '请选择这个时区里有效的日期和时间。': true,
  '单次定时要选一个将来的时间。': true,
};

export function WebhookUrlRevealDialog({
  webhookUrl,
  onDone,
}: {
  webhookUrl: string | null;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const fieldId = useId();
  return (
    <AlertDialogShell
      title={t('保存 Webhook 地址')}
      subtitle={t('关闭后无法再次查看，请现在复制并妥善保存。')}
      ariaLabel={t('保存 Webhook 地址')}
      open={webhookUrl !== null}
      onClose={onDone}
      dismissible={false}
      size="s"
      footer={
        <FormActions
          className="pt-0"
          primary={{ label: t('我已保存'), onClick: onDone, testId: 'schedule-webhook-saved' }}
        />
      }
    >
      <FormStack className="max-w-none">
        <FormField label={t('Webhook 地址')} htmlFor={fieldId}>
          <div className="flex items-start gap-1">
            <Textarea
              id={fieldId}
              readOnly
              rows={3}
              value={webhookUrl ?? ''}
              data-testid="schedule-webhook-url"
              className="min-h-0 min-w-0 flex-1 resize-none font-mono break-all"
              onFocus={(event) => {
                event.currentTarget.select();
                event.currentTarget.scrollTop = 0;
              }}
            />
            <CopyIconButton
              text={webhookUrl ?? ''}
              testId="schedule-webhook-copy"
              className="pointer-coarse:size-11"
            />
          </div>
        </FormField>
      </FormStack>
    </AlertDialogShell>
  );
}

export function SchedulePopover({
  schedule,
  candidates = [],
  candidatesQuery,
  deleted = false,
  anchor,
  now,
  open,
  onOpenChange,
  onWebhookUrl,
  trigger,
  children,
}: {
  schedule: ScheduleRecord | null;
  candidates?: readonly ScheduleCandidate[];
  candidatesQuery?: QueryLike | undefined;
  deleted?: boolean;
  anchor?: RefObject<HTMLElement | null>;
  now: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onWebhookUrl?: (url: string) => void;
  trigger: ReactElement;
  children: ReactNode;
}) {
  const narrow = useNarrow();
  const [locked, setLocked] = useState(false);
  const [localWebhookUrl, setLocalWebhookUrl] = useState<string | null>(null);
  const handleWebhookUrl = onWebhookUrl ?? setLocalWebhookUrl;
  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (!next && locked) return;
          onOpenChange(next);
        }}
      >
        <PopoverTrigger render={trigger}>{children}</PopoverTrigger>
        <PopoverContent
          data-testid="schedule-popover"
          {...(narrow
            ? {
                anchor,
                side: 'bottom' as const,
                align: 'start' as const,
                sideOffset: ({ anchor }: { anchor: { height: number } }) => -anchor.height,
                collisionPadding: {
                  top: anchor?.current?.getBoundingClientRect().top ?? 72,
                  bottom: 96,
                  left: 8,
                  right: 8,
                },
                collisionAvoidance: { side: 'shift' as const, align: 'shift' as const },
                className:
                  'max-h-(--available-height) w-(--available-width) gap-3 overflow-hidden p-3 pb-0',
              }
            : {
                side: 'left' as const,
                align: 'start' as const,
                sideOffset: 16,
                collisionPadding: { top: 60, right: 8, left: 8, bottom: 104 },
                collisionAvoidance: { side: 'flip' as const, align: 'shift' as const },
                className: 'max-h-(--available-height) w-80 gap-3 overflow-hidden p-3 pb-0',
              })}
        >
          {open && (
            <ScheduleEditor
              schedule={schedule}
              candidates={candidates}
              candidatesQuery={candidatesQuery}
              deleted={deleted}
              now={now}
              onLockChange={setLocked}
              onWebhookUrl={handleWebhookUrl}
              onDone={() => {
                setLocked(false);
                onOpenChange(false);
              }}
            />
          )}
        </PopoverContent>
      </Popover>
      {onWebhookUrl === undefined && (
        <WebhookUrlRevealDialog
          webhookUrl={localWebhookUrl}
          onDone={() => setLocalWebhookUrl(null)}
        />
      )}
    </>
  );
}

function ScheduleEditor({
  schedule,
  candidates,
  candidatesQuery,
  deleted,
  now,
  onLockChange,
  onWebhookUrl,
  onDone,
}: {
  schedule: ScheduleRecord | null;
  candidates: readonly ScheduleCandidate[];
  candidatesQuery: QueryLike | undefined;
  deleted: boolean;
  now: number;
  onLockChange: (locked: boolean) => void;
  onWebhookUrl: (url: string) => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const automationRuns = useAutomationRuns(schedule?.id ?? null, live && schedule !== null);
  const threadHref = useThreadHref();
  const taskId = useId();
  const tz = schedule?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const record = schedule === null ? null : toWireSchedule(schedule);
  const [draft, setDraft] = useState(() => scheduleDraft(record, now, tz));
  const [todoId, setTodoId] = useState(candidates[0]?.id ?? '');
  // The task list can arrive after the editor opens: preselect its first task then, as an open with the list ready does.
  if (todoId === '' && candidates[0] !== undefined) setTodoId(candidates[0].id);
  const candidatesLoading = schedule === null && candidatesQuery?.isPending === true;
  const [error, setError] = useState<{ text: string; detail?: string } | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const target =
    schedule === null
      ? (() => {
          const candidate = candidates.find((c) => c.id === todoId);
          return candidate === undefined
            ? undefined
            : {
                todoId: candidate.id,
                chiefThreadId: null,
                title: candidate.title,
                projectId: candidate.projectId,
              };
        })()
      : {
          todoId: schedule.todoId,
          chiefThreadId: schedule.chiefThreadId ?? null,
          title: scheduleTitle(schedule),
          projectId: schedule.projectId,
        };
  const busy = mutations.createSchedule.isPending || mutations.updateSchedule.isPending;
  const savable =
    !busy &&
    !deleted &&
    target !== undefined &&
    (target.chiefThreadId === null || draft.prompt.trim() !== '') &&
    (draft.trigger !== 'custom' || cronHasFiveFields(draft.cron));
  const save = async () => {
    if (!savable || target === undefined) return;
    if (!live) {
      blockDemoWrite();
      onDone();
      return;
    }
    setError(null);
    try {
      const body = scheduleBody(
        draft,
        {
          todoId: target.todoId,
          chiefThreadId: target.chiefThreadId,
          projectId: target.projectId,
          tz,
          enabled: record?.enabled ?? true,
        },
        now,
      );
      const saved =
        schedule === null
          ? await mutations.createSchedule.mutateAsync(body)
          : await mutations.updateSchedule.mutateAsync({ id: schedule.id, body });
      if (saved.webhookUrl !== undefined) onWebhookUrl(saved.webhookUrl);
      onDone();
    } catch (failure) {
      setError({
        text:
          describeError(failure, t, { serverText: false }) ??
          (failure instanceof Error && failure.message in SCHEDULE_VALIDATION_KEYS
            ? t(failure.message)
            : t('定时未能保存，请重试。')),
        ...(failure instanceof Error ? { detail: failure.message } : {}),
      });
    }
  };
  const closeRotateConfirm = () => {
    setConfirmRotate(false);
    onLockChange(false);
  };
  const rotateWebhook = async () => {
    if (schedule === null || target === undefined || busy || deleted) return;
    if (!live) {
      blockDemoWrite();
      closeRotateConfirm();
      return;
    }
    setError(null);
    try {
      const rotated = await mutations.updateSchedule.mutateAsync({
        id: schedule.id,
        body: {
          ...(target.todoId !== null ? { todoId: target.todoId } : {}),
          ...(target.chiefThreadId !== null ? { chiefThreadId: target.chiefThreadId } : {}),
          projectId: target.projectId,
          tz,
          prompt: draft.prompt,
          enabled: record?.enabled ?? true,
          kind: 'webhook',
          rotateWebhook: true,
        },
      });
      closeRotateConfirm();
      if (rotated.webhookUrl !== undefined) onWebhookUrl(rotated.webhookUrl);
      onDone();
    } catch (failure) {
      closeRotateConfirm();
      setError({
        text: describeError(failure, t, { serverText: false }) ?? t('定时未能保存，请重试。'),
        ...(failure instanceof Error ? { detail: failure.message } : {}),
      });
    }
  };
  const state = record === null ? null : scheduleViewState(record);
  const nextRun =
    record === null
      ? null
      : deleted ||
          state === 'finished' ||
          !record.enabled ||
          (record.nextRunAt === null && !isTriggerSchedule(record.kind))
        ? t('没有下一次')
        : record.nextRunAt === null
          ? t('等待触发')
          : scheduleWhen(record.nextRunAt, record.tz, now, t);
  const lastRun =
    record === null
      ? null
      : record.lastRunAt === null
        ? t('尚未运行')
        : joinMeta([
            relativeTime(record.lastRunAt, now, t),
            record.lastRunStatus === null
              ? null
              : t(RUN_STATUS[record.lastRunStatus] ?? record.lastRunStatus),
          ]);
  const blocker =
    busy || deleted || (schedule === null && candidates.length === 0)
      ? null
      : target === undefined
        ? t('先选择任务')
        : draft.trigger === 'custom' && !cronHasFiveFields(draft.cron)
          ? t('Cron 表达式有误')
          : null;
  const pausedNotice =
    record?.pausedReason != null && record.pausedReason.trim() !== ''
      ? schedulePauseReason(record.pausedReason, t)
      : null;
  const errorNotice =
    pausedNotice === null && record?.lastRunError != null && record.lastRunError.trim() !== ''
      ? record.lastRunError
      : null;
  const problem = pausedNotice ?? errorNotice;
  const bodyRef = useRef<HTMLDivElement>(null);
  useScrollFade(bodyRef);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const reveal = (event: FocusEvent) => {
      if (event.target instanceof Element) event.target.scrollIntoView({ block: 'nearest' });
    };
    body.addEventListener('focusin', reveal);
    return () => body.removeEventListener('focusin', reveal);
  }, []);
  return (
    <>
      <PopoverTitle className="shrink-0 truncate text-ui font-medium">
        {schedule === null ? t('新建定时') : scheduleTitle(schedule)}
      </PopoverTitle>
      <div
        ref={bodyRef}
        className={`${scrollFadeClassName()} -m-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto scroll-py-5 p-1 [--scroll-fade-size:16px]`}
      >
        {deleted && (
          <p role="status" className="m-0 text-ui text-destructive">
            {t('这条定时已被删除')}
          </p>
        )}
        {schedule === null ? (
          <QueryBoundary
            query={candidatesQuery}
            isEmpty={candidates.length === 0}
            loadingLabel={t('正在加载任务')}
            errorTitle={t('任务未能加载')}
            className="min-h-15"
            skeleton={
              <div aria-hidden="true" className="flex flex-col gap-2">
                <Skeleton className="h-5 w-8 animate-none rounded-sm bg-border" />
                <Skeleton className="h-8 w-full animate-none rounded-lg bg-border" />
              </div>
            }
            empty={
              <p className="m-0 text-ui text-content-secondary">
                {t('这里暂无可以定时的任务。先新建一个任务，或让 Coordinator 帮你新建定时。')}
              </p>
            }
          >
            <FormField label={t('任务')} htmlFor={taskId}>
              <FilterPicker
                options={candidates.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.title,
                  ...(candidate.place === undefined
                    ? {}
                    : { detail: candidate.place, group: candidate.place }),
                }))}
                value={todoId}
                onPick={setTodoId}
                disabled={busy}
                label={t('任务')}
                placeholder={t('搜索任务或项目')}
                noun={t('任务')}
                countLabel={(count) => t('{count} 个任务', { count })}
                triggerId={taskId}
                triggerClassName="w-full min-w-0 pointer-coarse:h-11"
                popupClassName="w-(--anchor-width) max-sm:w-(--anchor-width)"
                triggerContent={target === undefined ? t('选择任务') : undefined}
              />
            </FormField>
          </QueryBoundary>
        ) : (
          <dl data-testid="schedule-popover-runs" className="m-0 grid grid-cols-2 gap-2 text-ui">
            <div>
              <dt className="text-content-secondary">{t('下次运行')}</dt>
              <dd className="m-0 text-foreground">{nextRun}</dd>
            </div>
            <div>
              <dt className="text-content-secondary">{t('上次运行')}</dt>
              <dd className="m-0 text-foreground">{lastRun}</dd>
            </div>
            {problem !== null && (
              <dd
                className="col-span-2 m-0 break-words text-content-secondary"
                title={record?.pausedReason ?? record?.lastRunError ?? problem}
              >
                {problem}
              </dd>
            )}
          </dl>
        )}
        {schedule !== null && (live || (automationRuns.data?.length ?? 0) > 0) && (
          <section className="flex flex-col gap-1" aria-label={t('最近运行记录')}>
            <h3 className="m-0 text-ui font-medium text-content-secondary">{t('最近运行记录')}</h3>
            {automationRuns.isLoading ? (
              <p className="m-0 text-ui text-content-secondary">{t('正在加载运行记录…')}</p>
            ) : automationRuns.isError ? (
              <p role="status" className="m-0 text-ui text-destructive">
                {t('运行记录加载失败')}
              </p>
            ) : (automationRuns.data?.length ?? 0) === 0 ? (
              <p className="m-0 text-ui text-content-secondary">{t('暂无运行记录')}</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {automationRuns.data?.map((run) => (
                  <li key={run.id} className="flex items-baseline justify-between gap-2 text-ui">
                    <span
                      className="min-w-0 truncate text-foreground"
                      title={run.error ?? undefined}
                    >
                      {t(RUN_STATUS[run.status] ?? run.status)}
                    </span>
                    <span className="flex-none text-content-secondary tabular-nums">
                      {joinMeta([
                        relativeTime(run.createdAt, now, t),
                        run.tokensUsed > 0
                          ? t('{count} 个 token', { count: run.tokensUsed })
                          : null,
                      ])}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
        {(schedule !== null || candidates.length > 0 || candidatesLoading) && (
          <ScheduleFields
            value={draft}
            onChange={setDraft}
            tz={tz}
            disabled={busy || deleted}
            webhookMasked={schedule?.kind === 'webhook' ? (schedule.webhookMasked ?? null) : null}
            onRotateWebhook={
              schedule?.kind === 'webhook'
                ? () => {
                    onLockChange(true);
                    setConfirmRotate(true);
                  }
                : undefined
            }
          />
        )}
        {error !== null && (
          <p role="alert" title={error.detail} className="m-0 break-words text-ui text-destructive">
            {error.text}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 pb-3">
        {schedule !== null && (schedule.todoId !== null || schedule.chiefThreadId != null) && (
          <Button
            variant="ghost"
            size="sm"
            className="mr-auto -ml-2.5 text-content-secondary pointer-coarse:h-11"
            render={
              <Link
                to={
                  schedule.todoId !== null
                    ? threadHref(schedule.todoId)
                    : conversationAppHref(schedule.chiefThreadId ?? '')
                }
                onClick={onDone}
              />
            }
          >
            {schedule.todoId !== null ? t('打开任务') : t('打开对话')}
          </Button>
        )}
        {blocker !== null && (
          <span className="ml-auto min-w-0 truncate text-ui text-content-secondary">{blocker}</span>
        )}
        <Button
          variant="secondary"
          size="sm"
          className={`${blocker === null ? 'ml-auto' : ''} ${DIALOG_BUTTON} pointer-coarse:h-11 dark:bg-(--menu-hover) dark:hover:bg-(--sidebar-press)`}
          onClick={onDone}
        >
          {deleted ? t('关闭') : t('取消')}
        </Button>
        {!deleted && (
          <Button
            variant="primary"
            size="sm"
            className="text-ui pointer-coarse:h-11 dark:disabled:bg-(--menu-hover)/50"
            disabled={!savable}
            onClick={() => void save()}
          >
            {t('保存')}
          </Button>
        )}
      </div>
      <AlertDialogShell
        title={t('轮换 Webhook 地址')}
        ariaLabel={t('轮换 Webhook 地址')}
        open={confirmRotate}
        onClose={closeRotateConfirm}
        footer={
          <AlertDialogActions
            cancelLabel={t('取消')}
            confirmLabel={t('轮换地址')}
            confirmDisabled={busy}
            onCancel={closeRotateConfirm}
            onConfirm={() => void rotateWebhook()}
          />
        }
      >
        <p className="m-0 text-ui text-content-secondary">
          {t('轮换后，当前 Webhook 地址会立即失效，已接入的外部调用需要改为新地址。')}
        </p>
      </AlertDialogShell>
    </>
  );
}
