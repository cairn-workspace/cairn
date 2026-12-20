import { conversationAppHref } from '@cairn/shared';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useApiMutations, useAutomationRuns } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { joinMeta, relativeTime } from '../board/rel-time.js';
import { useThreadHref } from '../board/thread-link.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { FilterPicker } from '../components/filter-picker.js';
import { FormActions, FormField, FormStack } from '../components/form-layout.js';
import { QueryBoundary, type QueryLike, queryPhase } from '../components/query-state.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Textarea } from '../components/ui/textarea.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { scheduleWhen } from '../pages/schedule-summary.js';
import type { ScheduleRecord } from '../types/records.js';
import { ScheduleFields } from './schedule-fields.js';
import {
  cronHasFiveFields,
  isTriggerSchedule,
  scheduleBody,
  scheduleDraft,
  schedulePauseReason,
  scheduleSaveError,
  scheduleTitle,
  scheduleToday,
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

export function WebhookUrlRevealDialog({
  webhookUrl,
  onDone,
}: {
  webhookUrl: string | null;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const fieldId = useId();
  const [prevUrl, setPrevUrl] = useState(webhookUrl);
  const [copied, setCopied] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  if (webhookUrl !== prevUrl) {
    setPrevUrl(webhookUrl);
    setCopied(false);
    setConfirmClose(false);
  }
  const markCopied = () => {
    setCopied(true);
    setConfirmClose(false);
  };
  const handleDone = () => {
    if (!copied && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onDone();
  };
  return (
    <AlertDialogShell
      title={t('保存 Webhook 地址')}
      subtitle={t('关闭后无法再次查看，请现在复制并妥善保存。')}
      ariaLabel={t('保存 Webhook 地址')}
      open={webhookUrl !== null}
      onClose={handleDone}
      dismissible={false}
      size="s"
      footer={
        <FormActions
          className="pt-0"
          hint={confirmClose && !copied ? t('尚未复制地址，再次点击仍将关闭') : undefined}
          primary={{
            label: confirmClose && !copied ? t('仍要关闭') : t('我已保存'),
            onClick: handleDone,
            testId: 'schedule-webhook-saved',
          }}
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
              onCopy={markCopied}
              onFocus={(event) => {
                event.currentTarget.select();
                event.currentTarget.scrollTop = 0;
              }}
            />
            <CopyIconButton
              text={webhookUrl ?? ''}
              testId="schedule-webhook-copy"
              className="pointer-coarse:size-11"
              onCopied={markCopied}
            />
          </div>
        </FormField>
      </FormStack>
    </AlertDialogShell>
  );
}

/**
 * New and edit schedule, as an M dialog (chrome.md: new-item forms are M dialogs). Each opening starts from the saved
 * record; the editor stays mounted while the dialog closes so its exit does not flash another schedule.
 */
export function ScheduleDialog({
  schedule,
  candidates = [],
  candidatesQuery,
  deleted = false,
  now,
  open,
  onOpenChange,
  onWebhookUrl,
}: {
  schedule: ScheduleRecord | null;
  candidates?: readonly ScheduleCandidate[];
  candidatesQuery?: QueryLike | undefined;
  deleted?: boolean;
  now: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onWebhookUrl: (url: string) => void;
}) {
  const [opening, setOpening] = useState(0);
  const [shown, setShown] = useState(open);
  if (open !== shown) {
    setShown(open);
    if (open) setOpening((count) => count + 1);
  }
  return (
    <ScheduleEditor
      key={opening}
      open={open}
      schedule={schedule}
      candidates={candidates}
      candidatesQuery={candidatesQuery}
      deleted={deleted}
      now={now}
      onWebhookUrl={onWebhookUrl}
      onDone={() => onOpenChange(false)}
    />
  );
}

function ScheduleEditor({
  open,
  schedule,
  candidates,
  candidatesQuery,
  deleted,
  now,
  onWebhookUrl,
  onDone,
}: {
  open: boolean;
  schedule: ScheduleRecord | null;
  candidates: readonly ScheduleCandidate[];
  candidatesQuery: QueryLike | undefined;
  deleted: boolean;
  now: number;
  onWebhookUrl: (url: string) => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const automationRuns = useAutomationRuns(schedule?.id ?? null, open && live && schedule !== null);
  const threadHref = useThreadHref();
  const taskId = useId();
  const tz = schedule?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const record = schedule === null ? null : toWireSchedule(schedule);
  const [draft, setDraft] = useState(() => scheduleDraft(record, now, tz));
  const [todoId, setTodoId] = useState(candidates[0]?.id ?? '');
  // The task list can arrive after the editor opens: preselect its first task then, as an open with the list ready does.
  if (todoId === '' && candidates[0] !== undefined) setTodoId(candidates[0].id);
  const [error, setError] = useState<{ text: string; detail?: string } | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const candidatePhase =
    schedule === null ? queryPhase(candidatesQuery, candidates.length === 0) : 'ready';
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
  const promptMissing = target?.chiefThreadId != null && draft.prompt.trim() === '';
  const cronInvalid = draft.trigger === 'custom' && !cronHasFiveFields(draft.cron);
  const savable = !busy && !deleted && target !== undefined && !promptMissing && !cronInvalid;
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
          ...(record !== null ? { kind: record.kind, triggerSpec: record.triggerSpec } : {}),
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
        text: scheduleSaveError(failure, t),
        ...(failure instanceof Error ? { detail: failure.message } : {}),
      });
    }
  };
  const rotateWebhook = async () => {
    if (schedule === null || target === undefined || busy || deleted) return;
    if (!live) {
      blockDemoWrite();
      setConfirmRotate(false);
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
          ...(record?.kind === 'webhook' && record.triggerSpec != null
            ? { triggerSpec: record.triggerSpec }
            : {}),
          rotateWebhook: true,
        },
      });
      setConfirmRotate(false);
      if (rotated.webhookUrl !== undefined) onWebhookUrl(rotated.webhookUrl);
      onDone();
    } catch (failure) {
      setConfirmRotate(false);
      setError({
        text: scheduleSaveError(failure, t),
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
    busy || deleted || candidatePhase !== 'ready'
      ? null
      : target === undefined
        ? t('先选择任务')
        : cronInvalid
          ? t('Cron 表达式有误')
          : promptMissing
            ? t('先填写提示词')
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
  const openTarget =
    schedule === null
      ? null
      : schedule.todoId !== null
        ? { to: threadHref(schedule.todoId), label: t('打开任务') }
        : schedule.chiefThreadId != null
          ? { to: conversationAppHref(schedule.chiefThreadId), label: t('打开对话') }
          : null;
  // The foot's left slot says why the dialog cannot save, else links to what the schedule runs (chrome.md: Foot).
  const hint = deleted ? (
    <span role="status">{t('这条定时已被删除')}</span>
  ) : error !== null ? (
    <span role="alert" title={error.detail} className="break-words text-destructive">
      {error.text}
    </span>
  ) : blocker !== null ? (
    <span>{blocker}</span>
  ) : openTarget !== null ? (
    <Button
      variant="ghost"
      size="sm"
      className="-ml-2.5 text-ui font-normal text-content-secondary pointer-coarse:h-11"
      render={<Link to={openTarget.to} onClick={onDone} />}
    >
      {openTarget.label}
    </Button>
  ) : null;
  const fields =
    schedule === null && (candidatePhase === 'empty' || candidatePhase === 'error') ? (
      <QueryBoundary
        query={candidatesQuery}
        isEmpty={candidates.length === 0}
        loadingLabel={t('正在加载任务')}
        errorTitle={t('任务未能加载')}
        empty={
          <p className="m-0 text-ui text-content-secondary">
            {t('这里暂无可以定时的任务。先新建一个任务，或让 Coordinator 帮你新建定时。')}
          </p>
        }
      >
        {null}
      </QueryBoundary>
    ) : (
      <ScheduleFields
        value={draft}
        onChange={setDraft}
        tz={tz}
        today={scheduleToday(now, tz)}
        disabled={busy || deleted}
        webhookMasked={schedule?.kind === 'webhook' ? (schedule.webhookMasked ?? null) : null}
        onRotateWebhook={schedule?.kind === 'webhook' ? () => setConfirmRotate(true) : undefined}
        task={
          schedule === null ? (
            <QueryBoundary
              query={candidatesQuery}
              isEmpty={false}
              loadingLabel={t('正在加载任务')}
              errorTitle={t('任务未能加载')}
              className="min-h-8"
              skeleton={
                <Skeleton className="h-8 w-60 max-w-full animate-none rounded-(--radius-control) bg-border" />
              }
              empty={null}
            >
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
                triggerClassName="w-60 max-w-full pointer-coarse:h-11"
                align="end"
                triggerContent={target === undefined ? t('选择任务') : undefined}
              />
            </QueryBoundary>
          ) : undefined
        }
      />
    );
  return (
    <DialogShell
      title={schedule === null ? t('新建定时') : scheduleTitle(schedule)}
      open={open}
      size="m"
      onClose={() => {
        if (!confirmRotate) onDone();
      }}
      hint={hint}
      footer={
        <FormActions
          className="pt-0"
          secondary={{ label: deleted ? t('关闭') : t('取消'), onClick: onDone }}
          {...(deleted
            ? {}
            : { primary: { label: t('保存'), onClick: () => void save(), disabled: !savable } })}
        />
      }
    >
      <div className="flex flex-col gap-5">
        {record !== null && (
          <div className="flex flex-col gap-1">
            <dl data-testid="schedule-dialog-runs" className="m-0 grid grid-cols-2 gap-x-4 text-ui">
              <div>
                <dt className="text-content-secondary">{t('下次运行')}</dt>
                <dd className="m-0 text-foreground">{nextRun}</dd>
              </div>
              <div>
                <dt className="text-content-secondary">{t('上次运行')}</dt>
                <dd className="m-0 text-foreground">{lastRun}</dd>
              </div>
            </dl>
            {problem !== null && (
              <p
                className="m-0 break-words text-ui text-content-secondary"
                title={record.pausedReason ?? record.lastRunError ?? problem}
              >
                {problem}
              </p>
            )}
          </div>
        )}
        {fields}
        {schedule !== null && (live || (automationRuns.data?.length ?? 0) > 0) && (
          <section className="flex flex-col gap-1" aria-label={t('最近运行记录')}>
            <h3 className="m-0 text-ui font-medium text-foreground">{t('最近运行记录')}</h3>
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
      </div>
      <AlertDialogShell
        title={t('轮换 Webhook 地址')}
        ariaLabel={t('轮换 Webhook 地址')}
        open={confirmRotate}
        busy={busy}
        onClose={() => setConfirmRotate(false)}
        footer={
          <AlertDialogActions
            cancelLabel={t('取消')}
            confirmLabel={busy ? t('轮换中…') : t('轮换地址')}
            busy={busy}
            onCancel={() => setConfirmRotate(false)}
            onConfirm={() => void rotateWebhook()}
          />
        }
      >
        <p className="m-0 text-ui text-content-secondary">
          {t('轮换后，当前 Webhook 地址会立即失效，已接入的外部调用需要改为新地址。')}
        </p>
      </AlertDialogShell>
    </DialogShell>
  );
}
