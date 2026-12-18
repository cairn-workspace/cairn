import type { Phase } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, ChevronRight, CircleAlert, FileText } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type CompactionSummaryLiveTask,
  type CompactionSummaryView,
  fetchCompactionSummary,
} from '../api/compaction.js';
import { useLiveData } from '../api/provider.js';
import { OpenTaskContext } from '../board/open-task-context.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { CopyIconButton } from '../components/copy-icon-button.js';
import { Disclosure } from '../components/disclosure.js';
import { EmptyState } from '../components/empty-state.js';
import { StatusGlyph } from '../components/status-glyph.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { TaskGlyph, TodoGlanceContext } from '../detail/segments.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { taskStatus } from '../phase.js';

export const CompactionOpenContext = createContext<(markerId: string) => void>(() => {});

export function useCompactionOpen(): (markerId: string) => void {
  return useContext(CompactionOpenContext);
}

export function CompactionDialogHost({
  threadId,
  children,
}: {
  threadId: string | null;
  children: ReactNode;
}) {
  const [markerId, setMarkerId] = useState<string | null>(null);
  return (
    <CompactionOpenContext value={setMarkerId}>
      {children}
      {markerId !== null && threadId !== null ? (
        <CompactionDialog
          threadId={threadId}
          markerId={markerId}
          onClose={() => setMarkerId(null)}
        />
      ) : null}
    </CompactionOpenContext>
  );
}

function formatClock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(timestamp));
}

function formatSummaryMarkdown(
  summary: CompactionSummaryView,
  t: (key: string, params?: Record<string, string | number>) => string,
  glances: ReadonlyMap<string, { phase: Phase; title?: string }> | null,
): string {
  const lines: string[] = [`# ${t('对话摘要')}`];
  if (summary.lead !== '') lines.push('', summary.lead);
  if (summary.decisions.length > 0) {
    lines.push('', `## ${t('已定结论')}`);
    for (const item of summary.decisions) lines.push(`- ${item}`);
  }
  if (summary.tasks.length > 0 || summary.pending.length > 0) {
    lines.push('', `## ${t('关联任务与待办')}`);
    for (const task of summary.tasks) {
      const live = task.todoId !== null ? glances?.get(task.todoId) : undefined;
      const title = live?.title ?? task.title;
      const phase = live?.phase ?? task.phase;
      const statusText = phase !== null ? t(taskStatus(phase).word) : task.statusLabel;
      lines.push(
        `- ${statusText ? `[${statusText}] ` : ''}${title}${task.note ? `：${task.note}` : ''}`,
      );
    }
    for (const item of summary.pending) lines.push(`- [${t('待你确认')}] ${item}`);
  }
  if (summary.narrative.length > 0) {
    lines.push('', `## ${t('过程脉络')}`);
    for (const item of summary.narrative) {
      lines.push(`- ${item.label ? `${item.label}：` : ''}${item.text}`);
    }
  }
  if (summary.clues.length > 0) {
    lines.push('', `## ${t('技术线索')}`);
    for (const clue of summary.clues) lines.push(`- ${clue.replace(/`/g, '')}`);
  }
  if (summary.memoryCount !== undefined && summary.memoryCount > 0) {
    lines.push('', t('已同步 {count} 条长期记忆', { count: summary.memoryCount }));
  }
  return lines.join('\n');
}

function ClueText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return (
    <>
      {parts.map((part, index) => {
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return (
            <code key={index} className={CODE_PILL_CLS}>
              {part.slice(1, -1)}
            </code>
          );
        }
        return <span key={index}>{part}</span>;
      })}
    </>
  );
}

function SummaryLoadingSkeleton() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div
      data-testid="compaction-dialog-loading"
      aria-busy="true"
      className="flex min-h-60 flex-col gap-4"
    >
      <span role="status" className="sr-only">
        {t('正在读取摘要内容…')}
      </span>
      {shown && (
        <>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
          </div>
          <Skeleton className="h-28 w-full rounded-(--radius-card)" />
          <Skeleton className="h-36 w-full rounded-(--radius-card)" />
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-3/4" />
          </div>
        </>
      )}
    </div>
  );
}

function TaskSummaryRow({
  task,
  onOpenTask,
}: {
  task: CompactionSummaryLiveTask;
  onOpenTask: ((todoId: string) => void) | null;
}) {
  const { t } = useI18n();
  const glances = useContext(TodoGlanceContext);
  const live = task.todoId !== null ? glances?.get(task.todoId) : undefined;
  const title = live?.title ?? task.title;
  const phase = live?.phase ?? task.phase;
  const statusInfo = phase !== null ? taskStatus(phase) : null;
  const statusWord = statusInfo !== null ? t(statusInfo.word) : task.statusLabel;

  const content = (
    <>
      {phase !== null ? (
        <TaskGlyph phase={phase} />
      ) : (
        <StatusGlyph kind="ring" className="size-3.5 text-content-secondary" />
      )}
      <span className="min-w-0 flex-1 text-left text-ui leading-5 text-foreground [overflow-wrap:anywhere] max-sm:line-clamp-2">
        {title}
      </span>
      {statusWord !== null && statusWord !== '' && (
        <span
          className={cn(
            'flex-none text-caption font-medium',
            statusInfo !== null ? statusInfo.ink : 'text-content-secondary',
          )}
        >
          {statusWord}
        </span>
      )}
      {task.todoId !== null && onOpenTask !== null && (
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 flex-none text-content-faint transition-colors duration-(--dur-fast) group-hover/task:text-foreground"
        />
      )}
    </>
  );

  if (task.todoId !== null && onOpenTask !== null) {
    const todoId = task.todoId;
    return (
      <Button
        variant="ghost"
        data-testid="compaction-task-row"
        onClick={() => onOpenTask(todoId)}
        className="group/task h-auto min-h-9 w-full justify-start gap-2 rounded-(--radius-control) px-2.5 py-1.5 text-left font-normal whitespace-normal hover:bg-(--menu-hover) pointer-coarse:min-h-11"
      >
        {content}
      </Button>
    );
  }

  return (
    <div
      data-testid="compaction-task-row"
      className="flex min-h-9 w-full items-center gap-2 rounded-(--radius-control) px-2.5 py-1.5"
    >
      {content}
    </div>
  );
}

function CompactionDialog({
  threadId,
  markerId,
  onClose,
}: {
  threadId: string;
  markerId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const glances = useContext(TodoGlanceContext);
  const openTask = useContext(OpenTaskContext);
  const [summary, setSummary] = useState<CompactionSummaryView | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'empty' | 'error'>('loading');
  const [cluesOpen, setCluesOpen] = useState(false);
  const cluesId = useId();
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    if (teamId === undefined) {
      setState('error');
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setState('loading');
    try {
      const response = await fetchCompactionSummary({
        teamId,
        threadId,
        markerId,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.empty || response.summary === null) {
        setSummary(null);
        setState('empty');
      } else {
        setSummary(response.summary);
        setState('ready');
      }
    } catch {
      if (controller.signal.aborted) return;
      setState('error');
    }
  }, [markerId, teamId, threadId]);

  useEffect(() => {
    setSummary(null);
    setCluesOpen(false);
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  const subtitle = useMemo(() => {
    if (state === 'loading') return t('正在读取摘要内容…');
    if (state === 'error' || state === 'empty' || summary === null) return undefined;
    const count = summary.messageCount ?? 0;
    if (summary.startAt != null && summary.endAt != null && count > 0) {
      return t('{start} – {end} · 压缩 {count} 条对话', {
        start: formatClock(summary.startAt),
        end: formatClock(summary.endAt),
        count,
      });
    }
    if (count > 0) return t('压缩 {count} 条对话', { count });
    return t('已保存的对话摘要');
  }, [state, summary, t]);

  const copyMarkdown = useMemo(
    () => (summary === null ? '' : formatSummaryMarkdown(summary, t, glances)),
    [glances, summary, t],
  );

  const handleOpenTask = useMemo(() => {
    if (openTask === null) return null;
    return (todoId: string) => {
      onClose();
      openTask(todoId);
    };
  }, [onClose, openTask]);

  const actionItemsCount = summary === null ? 0 : summary.tasks.length + summary.pending.length;

  return (
    <DialogShell
      title={t('对话摘要')}
      subtitle={subtitle}
      open
      onClose={onClose}
      size="l"
      headerAction={
        state === 'ready' && summary !== null ? (
          <CopyIconButton
            text={copyMarkdown}
            label={t('复制摘要')}
            copiedLabel={t('已复制')}
            side="bottom"
            size="icon-sm"
            testId="compaction-dialog-copy"
            className="-mt-0.5 text-content-secondary hover:text-foreground pointer-coarse:size-11"
          />
        ) : undefined
      }
    >
      {state === 'loading' && <SummaryLoadingSkeleton />}
      {state === 'error' && (
        <EmptyState
          icon={CircleAlert}
          title={t('未能加载这段摘要')}
          description={t('读取摘要时连接中断，请重试。')}
          secondaryAction={{
            label: t('重试'),
            onClick: () => void load(),
            testId: 'compaction-dialog-retry',
          }}
          testId="compaction-dialog-error"
        />
      )}
      {state === 'empty' && (
        <EmptyState
          icon={FileText}
          title={t('这次压缩暂无摘要')}
          description={t('这段区间内没有可整理的对话内容。')}
          testId="compaction-dialog-empty"
        />
      )}
      {state === 'ready' && summary !== null && (
        <div
          data-testid="compaction-dialog-summary"
          className="flex min-w-0 flex-col gap-4 select-text"
        >
          {summary.lead !== '' && (
            <p className="m-0 text-ui leading-5.5 text-foreground [overflow-wrap:anywhere]">
              {summary.lead}
            </p>
          )}

          {summary.decisions.length > 0 && (
            <section
              aria-label={t('已定结论')}
              className="flex flex-col gap-2 rounded-(--radius-card) bg-group px-3.5 py-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="m-0 text-caption font-medium text-content-secondary">
                  {t('已定结论')}
                </h3>
                <span className="text-caption font-medium text-content-secondary">
                  {t('{count} 项', { count: summary.decisions.length })}
                </span>
              </div>
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {summary.decisions.map((decision, index) => (
                  <li
                    key={`${index}:${decision}`}
                    className="flex items-start gap-2 text-ui leading-5.5 text-foreground [overflow-wrap:anywhere]"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-2 size-1.5 flex-none rounded-full bg-content-faint"
                    />
                    <span className="min-w-0 flex-1">{decision}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {actionItemsCount > 0 && (
            <section
              aria-label={t('关联任务与待办')}
              className="flex flex-col gap-0.5 rounded-(--radius-card) bg-group p-1.5"
            >
              <div className="flex items-center justify-between gap-2 px-2.5 pt-1.5 pb-1">
                <h3 className="m-0 text-caption font-medium text-content-secondary">
                  {t('关联任务与待办')}
                </h3>
                <span className="text-caption font-medium text-content-secondary">
                  {t('{count} 项', { count: actionItemsCount })}
                </span>
              </div>
              {summary.tasks.map((task, index) => (
                <TaskSummaryRow
                  key={task.todoId ?? `${index}:${task.title}`}
                  task={task}
                  onOpenTask={handleOpenTask}
                />
              ))}
              {summary.pending.map((item, index) => (
                <div
                  key={`${index}:${item}`}
                  data-testid="compaction-pending-row"
                  className="flex min-h-9 w-full items-center gap-2 rounded-(--radius-control) px-2.5 py-1.5"
                >
                  <StatusGlyph kind="attention" className="size-3.5 text-tint-wait-ink" />
                  <span className="min-w-0 flex-1 text-ui leading-5 text-foreground [overflow-wrap:anywhere] max-sm:line-clamp-2">
                    {item}
                  </span>
                  <span className="flex-none text-caption font-medium text-(--accent-text)">
                    {t('待你确认')}
                  </span>
                </div>
              ))}
            </section>
          )}

          {summary.narrative.length > 0 && (
            <section aria-label={t('过程脉络')} className="flex flex-col gap-2 px-0.5">
              <h3 className="m-0 text-caption font-medium text-content-secondary">
                {t('过程脉络')}
              </h3>
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {summary.narrative.map((item, index) => (
                  <li
                    key={`${index}:${item.text}`}
                    className="text-ui leading-5.5 text-content-secondary [overflow-wrap:anywhere]"
                  >
                    {item.label !== undefined && item.label !== '' && (
                      <span className="font-medium text-foreground">{item.label}：</span>
                    )}
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(summary.clues.length > 0 ||
            (summary.memoryCount !== undefined && summary.memoryCount > 0)) && (
            <div className="flex flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {summary.clues.length > 0 ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="compaction-dialog-clues-toggle"
                    aria-expanded={cluesOpen}
                    aria-controls={cluesId}
                    onClick={() => setCluesOpen((value) => !value)}
                    className="-ml-2 px-2 font-normal text-content-secondary hover:text-foreground pointer-coarse:h-11"
                  >
                    <span>
                      {cluesOpen
                        ? t('收起技术线索')
                        : t('展开技术线索 · {count} 项', { count: summary.clues.length })}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'size-4 transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                        cluesOpen && 'rotate-180',
                      )}
                    />
                  </Button>
                ) : (
                  <span />
                )}
                {summary.memoryCount !== undefined && summary.memoryCount > 0 && (
                  <span className="text-caption font-medium text-content-secondary">
                    {t('已同步 {count} 条长期记忆', { count: summary.memoryCount })}
                  </span>
                )}
              </div>
              {summary.clues.length > 0 && (
                <Disclosure open={cluesOpen}>
                  <div
                    id={cluesId}
                    data-testid="compaction-dialog-clues"
                    className="mt-2 flex flex-col gap-2 rounded-(--radius-card) bg-group px-3.5 py-3"
                  >
                    {summary.clues.map((clue, index) => (
                      <div
                        key={`${index}:${clue}`}
                        className="text-ui leading-5.5 text-content-secondary [overflow-wrap:anywhere]"
                      >
                        <ClueText text={clue} />
                      </div>
                    ))}
                  </div>
                </Disclosure>
              )}
            </div>
          )}
        </div>
      )}
    </DialogShell>
  );
}
