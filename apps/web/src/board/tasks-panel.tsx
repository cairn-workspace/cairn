import { IN_PROGRESS_PHASES, type OarSession, type TodoExecution } from '@cairn/shared';
import { cn } from 'cn';
import { Archive, ChevronRight, CircleCheck, RotateCw, X } from 'lucide-react';
import {
  type ReactNode,
  type UIEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router';
import { useApiMutations, useChief, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { todoGlanceOf } from '../chief/chief-task-refs.js';
import { useListFlip } from '../components/continuity-motion.js';
import { RollNumber } from '../components/growth.js';
import { ICON_BTN, ICON_BTN_ICON, IconTooltip } from '../components/icon-tooltip.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { TaskGlyph } from '../components/task-glyph.js';
import { TaskRelationLine } from '../components/thread/task-relation-line.js';
import { TaskRow } from '../components/thread/task-row.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { TaskHoverCardData } from '../detail/task-hover-card.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { groupHelpersByParent } from '../oar/helper-sessions.js';
import { HelperSubRows } from '../oar/helper-sub-rows.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import { toastArchived } from './archive-toast.js';
import { DRAWER_ROW, DRAWER_SECTION_LABEL, ROW_STACK } from './drawer-rows.js';
import { compactAge, relativeTime, shortDate } from './rel-time.js';
import { StopAndDoneConfirm } from './stop-and-done-confirm.js';
import { TaskRowMenu } from './task-row-menu.js';
import {
  ACTIVE_SECTIONS,
  type ActiveSection,
  bySection,
  canArchiveTodo,
  canRetryTodo,
  deadEndBlockers,
  glyphOf,
  isWaiting,
  leftControlOf,
  type QuestionTarget,
  questionRowCopy,
  SECTION_LABEL,
  type StandaloneQuestion,
  type TaskEntry,
  type TaskRowCopy,
  type TaskSection,
  taskRelationLinks,
  taskRowCopy,
  titlesNeedingProject,
  unfinishableLead,
} from './tasks-sections.js';
import { canMarkDone, useMarkDone } from './use-mark-done.js';

const SKELETON_BAR = 'animate-none rounded-(--radius-tile) bg-border';

function TasksSkeleton() {
  return (
    <div data-testid="tasks-skeleton" aria-hidden="true" className="flex flex-col gap-0.5">
      <div className="flex h-8 items-center px-3">
        <Skeleton className={`h-3 w-14 ${SKELETON_BAR}`} />
      </div>
      {[0.6, 0.45, 0.7].map((width) => (
        <div key={width} className="flex h-(--row-h) items-center gap-4 pr-2.5 pl-3">
          <Skeleton className={cn(SKELETON_BAR, 'size-4 rounded-(--radius-mark)')} />
          <Skeleton className={`h-3 ${SKELETON_BAR}`} style={{ width: `${width * 100}%` }} />
        </div>
      ))}
    </div>
  );
}

const MOVE_FRESH_MS = 1500;

function useMoved(entries: readonly TaskEntry[], ready: boolean): ReadonlySet<string> {
  const placed = useRef<Map<string, TaskSection> | null>(null);
  const movedAt = useRef(new Map<string, number>());
  const [, setTick] = useState(0);
  const now = Date.now();
  if (ready) {
    const before = placed.current;
    placed.current = new Map(entries.map((entry) => [entry.todo.id, entry.section]));
    if (before !== null)
      for (const entry of entries) {
        const was = before.get(entry.todo.id);
        if (was !== undefined && was !== entry.section) movedAt.current.set(entry.todo.id, now);
      }
  }
  const moved = new Set<string>();
  let nextExpiry = Number.POSITIVE_INFINITY;
  if (ready) {
    for (const entry of entries) {
      const at = movedAt.current.get(entry.todo.id);
      if (at === undefined) continue;
      if (now - at < MOVE_FRESH_MS) {
        moved.add(entry.todo.id);
        nextExpiry = Math.min(nextExpiry, at + MOVE_FRESH_MS);
      }
    }
  }
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(
      () => setTick((count) => count + 1),
      Math.max(1, nextExpiry - Date.now() + 1),
    );
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);
  return moved;
}

function SectionHeader({
  section,
  count,
  flash = false,
  action,
}: {
  section: TaskSection;
  count: number;
  flash?: boolean;
  action?: ReactNode;
}) {
  const { t } = useI18n();
  const accent = isWaiting(section);
  const heading = (
    <h3 className={DRAWER_SECTION_LABEL}>
      {t(SECTION_LABEL[section])}
      <span
        key={flash ? count : undefined}
        data-flash={flash ? '' : undefined}
        className={cn('tabular-nums', accent && 'text-(--waiting-ink)', flash && 'grow-flash')}
      >
        {count}
      </span>
    </h3>
  );
  if (action == null) return heading;
  return (
    <div className="flex items-center justify-between gap-2 pr-2">
      {heading}
      {action}
    </div>
  );
}

// A folded section (接下来, 已完成): its label row toggles it; the count flashes once when a task lands in it.
function FoldSection({
  testId,
  section,
  label,
  count,
  flash,
  open,
  onToggle,
  children,
}: {
  testId: string;
  section: TaskSection;
  label: string;
  count: number;
  flash: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section data-testid={testId} data-section={section} className={ROW_STACK}>
      <button
        type="button"
        data-slot="drawer-row"
        data-testid={`${testId}-toggle`}
        aria-expanded={open}
        onClick={onToggle}
        className={cn(DRAWER_ROW, DRAWER_SECTION_LABEL, 'justify-start hover:text-foreground')}
      >
        <span>{label}</span>
        <span
          key={flash ? count : undefined}
          data-flash={flash ? '' : undefined}
          className={cn('tabular-nums', flash && 'grow-flash')}
        >
          {count}
        </span>
        <ChevronRight
          aria-hidden="true"
          strokeWidth={1.75}
          className={cn('size-3.5 text-content-faint', open && 'rotate-90')}
        />
      </button>
      {open && children}
    </section>
  );
}

function SelectionBar({
  todos,
  onClear,
  onKeepFailed,
}: {
  todos: readonly TaskEntry['todo'][];
  onClear: () => void;
  onKeepFailed: (ids: string[]) => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const { stopAndDoneTodo } = useApiMutations(teamId);
  const [confirming, setConfirming] = useState(false);
  const [resolving, setResolving] = useState(false);
  const resolve = async () => {
    if (!live) {
      setConfirming(false);
      blockDemoWrite();
      return;
    }
    if (resolving) return;
    setResolving(true);
    try {
      const results = await Promise.allSettled(
        todos.map((todo) => stopAndDoneTodo.mutateAsync(todo.id)),
      );
      const failedIds = todos
        .filter((_, index) => results[index]?.status === 'rejected')
        .map((todo) => todo.id);
      if (failedIds.length > 0) {
        toastError(t('{n} 个任务未能标记完成，请重试。', { n: failedIds.length }), null);
        onKeepFailed(failedIds);
        return;
      }
      const anyStopping = results.some(
        (result) => result.status === 'fulfilled' && result.value.state === 'stopping',
      );
      toastSuccess(
        anyStopping
          ? t('已通知停止，执行端确认后这 {n} 个任务会标记为完成。', { n: todos.length })
          : t('{n} 个任务已标记完成。', { n: todos.length }),
      );
      onClear();
    } finally {
      setResolving(false);
      setConfirming(false);
    }
  };
  const running = todos.some((todo) =>
    (IN_PROGRESS_PHASES as readonly string[]).includes(todo.phase),
  );
  const selectedParts = t('已选 {n} 个', { n: '__COUNT__' }).split('__COUNT__');
  // A floating bar in the popover material (Rex's L2 with its edge), ink text, ghost buttons on the shared plates; groups
  // by space, no dividers (V4, V28).
  return (
    <div
      data-slot="tasks-selection-bar"
      className="dock-enter sticky bottom-2 z-10 mx-auto mt-auto flex h-11 w-fit items-center gap-0.5 rounded-full bg-popover px-1.5 text-ui text-foreground shadow-(--popover-edge)"
    >
      <span className="px-3 text-content-secondary tabular-nums">
        {selectedParts[0]}
        <RollNumber value={todos.length} />
        {selectedParts[1] ?? ''}
      </span>
      <Button
        variant="ghost"
        data-testid="tasks-selection-resolve"
        disabled={resolving}
        onClick={() => (running ? setConfirming(true) : void resolve())}
        className="h-8 gap-2 px-3 text-ui"
      >
        {resolving ? (
          <RingSpinner className="size-4 text-running" />
        ) : (
          <CircleCheck aria-hidden className="size-4" strokeWidth={1.75} />
        )}
        {t('完成')}
      </Button>
      <IconTooltip
        label={t('取消选择')}
        trigger={
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('取消选择')}
            onClick={onClear}
            className={ICON_BTN}
          />
        }
      >
        <X aria-hidden className={ICON_BTN_ICON} strokeWidth={1.75} />
      </IconTooltip>
      <StopAndDoneConfirm
        open={confirming}
        busy={resolving}
        onClose={() => {
          if (!resolving) setConfirming(false);
        }}
        onConfirm={() => void resolve()}
      />
    </div>
  );
}

function PanelTaskRow({
  entry,
  entries,
  lookup,
  place,
  projectName,
  moved,
  selected,
  selectionActive,
  open: expanded,
  onToggle,
  now,
  onOpenThread,
  onOpenQuestion,
  helpers = [],
  onOpenHelper,
  readOnly = false,
}: {
  selected: boolean;
  selectionActive: boolean;
  open: boolean;
  onToggle: () => void;
  entry: TaskEntry;
  entries: readonly TaskEntry[];
  lookup: (id: string) => TaskEntry['todo'] | undefined;
  place: { name: string; shown: boolean } | undefined;
  projectName?: string | undefined;
  moved: boolean;
  now: number;
  onOpenThread: (id: string) => void;
  onOpenQuestion: (question: QuestionTarget) => void;
  helpers?: readonly OarSession[];
  onOpenHelper?: ((helper: OarSession, parentTodo: TaskEntry['todo']) => void) | undefined;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const { markDone, dialogs } = useMarkDone(entry.todo);
  const copy: TaskRowCopy = taskRowCopy(entry, undefined, lookup);
  const relationLinks = taskRelationLinks(entry.todo, entries);
  const relationNode =
    relationLinks.length === 0 ? null : (
      <TaskRelationLine links={relationLinks} onOpenThread={onOpenThread} />
    );
  const helperNode =
    helpers.length === 0 ? null : (
      <HelperSubRows
        helpers={helpers}
        now={now}
        onOpenHelper={(helper) => {
          if (onOpenHelper !== undefined) {
            onOpenHelper(helper, entry.todo);
          } else {
            onOpenThread(entry.todo.id);
          }
        }}
      />
    );
  const below =
    relationNode === null && helperNode === null ? null : (
      <>
        {relationNode}
        {helperNode}
      </>
    );
  const showWhat =
    entry.section === 'failed' ||
    entry.todo.waitingOn != null ||
    (entry.section === 'working' &&
      (entry.todo.retry != null ||
        entry.todo.quotaWait != null ||
        entry.todo.ship?.state === 'queued' ||
        entry.todo.ship?.state === 'shipping' ||
        entry.todo.mergeConflict?.state === 'handing_back'));
  const question = entry.question;
  const glance = todoGlanceOf(entry.todo);
  const blockedBy = relationLinks.find((link) => link.kind === 'blocked_by');
  const waitNotice =
    entry.todo.phase === 'failed'
      ? null
      : question !== undefined && question.text !== ''
        ? question.text
        : entry.todo.phase === 'waiting_merge'
          ? entry.todo.mergeConflict != null ||
            entry.todo.ship?.state === 'failed' ||
            (entry.todo.ship?.target != null && entry.todo.ship.target.trim() !== '')
            ? t(copy.what.key, copy.what.params)
            : null
          : blockedBy !== undefined
            ? t(blockedBy.label.key, blockedBy.label.params)
            : entry.todo.waitingOn?.on === 'machine'
              ? t('等待执行机上线')
              : entry.todo.waitingOn?.on === 'quota' ||
                  entry.todo.quotaWait != null ||
                  entry.todo.retry != null ||
                  entry.section === 'needs_input'
                ? t(copy.what.key, copy.what.params)
                : null;
  const statusOverride: Pick<
    TaskHoverCardData,
    'statusLabel' | 'statusTone' | 'statusGlyph'
  > | null =
    entry.section === 'needs_input' &&
    entry.todo.owner === 'owner' &&
    (entry.todo.phase === 'planning' ||
      entry.todo.phase === 'building' ||
      entry.todo.phase === 'queued')
      ? {
          statusLabel: t(copy.word),
          statusTone: 'confirm',
          statusGlyph: <TaskGlyph phase="needs_input" className="size-3.5 shrink-0" />,
        }
      : entry.todo.phase === 'todo' && entry.section === 'working'
        ? {
            statusLabel: t(copy.word),
            statusTone: 'running',
            statusGlyph: <TaskGlyph phase="building" className="size-3.5 shrink-0" />,
          }
        : null;
  const hoverCard: TaskHoverCardData = {
    label: entry.todo.title,
    phase: entry.todo.phase,
    phaseAt: entry.todo.phaseAt,
    now,
    projectId: entry.todo.projectId,
    ...(projectName !== undefined ? { projectName } : {}),
    ...(glance.execution !== undefined ? { execution: glance.execution } : {}),
    ...(glance.failureCause !== undefined ? { failureCause: glance.failureCause } : {}),
    ...(glance.waitingOn !== undefined ? { waitingOn: glance.waitingOn } : {}),
    waitNotice,
    ...(statusOverride ?? {}),
  };
  const open = () =>
    question === undefined
      ? onOpenThread(entry.todo.id)
      : onOpenQuestion({
          requestId: question.requestId,
          threadId: question.threadId,
          projectId: question.projectId,
        });
  const leftControl = readOnly ? 'status-icon' : leftControlOf(entry.todo);
  const unfinishable = leftControl === 'checkbox' ? null : unfinishableLead(entry.todo);
  const showRetry = !readOnly && leftControl === 'status-icon' && canRetryTodo(entry.todo);
  const showArchive = !readOnly && showRetry && canArchiveTodo(entry.todo);
  const retry = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.orchestrateTodo.mutate(entry.todo.id, {
      onSuccess: () => toastSuccess(t('已重新提交重试')),
      onError: (error) => toastError(t('无法重试任务，请重试。'), error),
    });
  };
  const [archiving, setArchiving] = useState(false);
  const archive = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    if (archiving) return;
    setArchiving(true);
    void mutations.setTodoArchived
      .mutateAsync({ id: entry.todo.id, archived: true })
      .then(
        () =>
          toastArchived(t, entry.todo.title, (handlers) => {
            void mutations.setTodoArchived
              .mutateAsync({ id: entry.todo.id, archived: false })
              .catch((error: unknown) => handlers.onError(error));
          }),
        (error: unknown) => toastError(t('无法归档任务。'), error),
      )
      .finally(() => {
        setArchiving(false);
      });
  };
  const actions =
    showRetry || showArchive ? (
      <>
        {showRetry && (
          <IconTooltip
            label={t('重试')}
            trigger={
              <Button
                variant="ghost"
                size="icon-xs"
                data-testid="task-row-retry"
                aria-label={t('重试：{title}', { title: entry.todo.title })}
                disabled={mutations.orchestrateTodo.isPending}
                onClick={retry}
                className="size-6 text-content-secondary hover:text-foreground max-sm:size-11 pointer-coarse:size-11"
              />
            }
          >
            <RotateCw aria-hidden className="size-3.5" strokeWidth={1.75} />
          </IconTooltip>
        )}
        {showArchive && (
          <IconTooltip
            label={t('归档')}
            trigger={
              <Button
                variant="ghost"
                size="icon-xs"
                data-testid="task-row-archive"
                aria-label={t('归档：{title}', { title: entry.todo.title })}
                disabled={archiving}
                onClick={archive}
                className="size-6 text-content-secondary hover:text-foreground max-sm:size-11 pointer-coarse:size-11"
              />
            }
          >
            <Archive aria-hidden className="size-3.5" strokeWidth={1.75} />
          </IconTooltip>
        )}
      </>
    ) : null;
  return (
    <>
      <TaskRow
        title={entry.todo.title}
        glyph={unfinishable?.glyph ?? glyphOf(entry)}
        {...(unfinishable?.why != null ? { why: t(unfinishable.why) } : {})}
        word={t(copy.word)}
        what={
          question !== undefined && question.text !== ''
            ? question.text
            : t(copy.what.key, copy.what.params)
        }
        where={copy.where === null ? null : t(copy.where)}
        age={relativeTime(entry.todo.phaseAt, now, t)}
        stamp={compactAge(entry.todo.phaseAt, now)}
        {...(entry.section === 'resolved' ? { date: shortDate(entry.todo.phaseAt, t) } : {})}
        waiting={copy.waiting}
        showWhat={showWhat}
        {...(place !== undefined ? { place } : {})}
        muted={entry.section === 'resolved'}
        selectionActive={selectionActive}
        check={
          leftControl === 'checkbox'
            ? {
                label: t('选择：{title}', { title: entry.todo.title }),
                checked: selected,
                onCheck: onToggle,
              }
            : 'none'
        }
        actions={actions}
        menu={
          <TaskRowMenu
            todo={entry.todo}
            deadEndBlockers={deadEndBlockers(entry.todo, lookup)}
            onOpen={open}
            onMarkDone={markDone}
            readOnly={readOnly}
          />
        }
        below={below}
        hoverCard={hoverCard}
        onOpen={open}
        open={expanded}
        grow={moved}
      />
      {dialogs}
    </>
  );
}

export type DetailsFold = 'up_next' | 'resolved';

export interface DetailsListMemory {
  folds: Readonly<Record<DetailsFold, boolean>>;
  returnedTaskId: string | null;
  toggleFold: (fold: DetailsFold) => void;
  scrollRef: (node: HTMLElement | null) => void;
  onScroll: (event: UIEvent<HTMLElement>) => void;
}

const COLLAPSED_FOLDS: Readonly<Record<DetailsFold, boolean>> = { up_next: false, resolved: false };

export function useDetailsListMemory(
  conversation: string,
  openedTaskId: string | null,
): DetailsListMemory {
  const [shown, setShown] = useState(conversation);
  const [folds, setFolds] = useState<Readonly<Record<DetailsFold, boolean>>>(COLLAPSED_FOLDS);
  const [returnedTaskId, setReturnedTaskId] = useState<string | null>(openedTaskId);
  const scrollTop = useRef(0);
  if (shown !== conversation) {
    setShown(conversation);
    setFolds(COLLAPSED_FOLDS);
    setReturnedTaskId(openedTaskId);
    scrollTop.current = 0;
  } else if (openedTaskId !== null && openedTaskId !== returnedTaskId) {
    setReturnedTaskId(openedTaskId);
  }
  const toggleFold = useCallback(
    (fold: DetailsFold) => setFolds((prev) => ({ ...prev, [fold]: !prev[fold] })),
    [],
  );
  const scrollRef = useCallback((node: HTMLElement | null) => {
    if (node !== null) node.scrollTop = scrollTop.current;
  }, []);
  const onScroll = useCallback((event: UIEvent<HTMLElement>) => {
    scrollTop.current = event.currentTarget.scrollTop;
  }, []);
  return useMemo(
    () => ({ folds, returnedTaskId, toggleFold, scrollRef, onScroll }),
    [folds, returnedTaskId, toggleFold, scrollRef, onScroll],
  );
}

export interface TasksPanelProps {
  entries: readonly TaskEntry[];
  folds: DetailsListMemory['folds'];
  onToggleFold: DetailsListMemory['toggleFold'];
  questions: readonly StandaloneQuestion[];
  projectId: string | null;
  now: number;
  openThreadId?: string | null;
  dockedTask?: boolean;
  focusRowOnClose?: boolean;
  returnedTaskId?: string | null;
  onOpenThread: (id: string) => void;
  onOpenQuestion: (question: QuestionTarget) => void;
  query?: QueryLike;
  helperSessions?: readonly OarSession[] | undefined;
  onOpenHelper?: ((helper: OarSession, parentTodo: TaskEntry['todo']) => void) | undefined;
  readOnly?: boolean;
  active?: boolean;
}

function quotedTodoExecutionForQuestion(
  question: StandaloneQuestion,
  entries: readonly TaskEntry[],
): TodoExecution | undefined {
  const candidates = entries
    .filter(
      (entry) =>
        entry.todo.title.trim() !== '' && question.text.includes(`「${entry.todo.title}」`),
    )
    .map((entry) => ({ entry, execution: todoGlanceOf(entry.todo).execution }))
    .filter(
      (item): item is { entry: TaskEntry; execution: TodoExecution } =>
        item.execution !== undefined,
    )
    .sort((a, b) => {
      const aScope =
        question.projectId !== null && a.entry.todo.projectId === question.projectId ? 1 : 0;
      const bScope =
        question.projectId !== null && b.entry.todo.projectId === question.projectId ? 1 : 0;
      if (aScope !== bScope) return bScope - aScope;
      if (a.entry.todo.title.length !== b.entry.todo.title.length) {
        return b.entry.todo.title.length - a.entry.todo.title.length;
      }
      return b.entry.todo.phaseAt - a.entry.todo.phaseAt;
    });
  return candidates[0]?.execution;
}

export function questionHoverCardData(
  question: StandaloneQuestion,
  entries: readonly TaskEntry[],
  options: {
    now: number;
    projectName?: string | undefined;
    questionText: string;
    coordinatorExecution?: TodoExecution | undefined;
  },
): TaskHoverCardData {
  const execution =
    question.execution ??
    quotedTodoExecutionForQuestion(question, entries) ??
    options.coordinatorExecution;
  return {
    label: question.header,
    phase: 'needs_input',
    phaseAt: question.createdAt,
    now: options.now,
    ...(question.projectId !== null ? { projectId: question.projectId } : {}),
    ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
    ...(execution !== undefined ? { execution } : {}),
    waitNotice: options.questionText,
  };
}

/**
 * The drawer's 详情 tab (plan S7): what is active now in Duet order, then 接下来 and 已完成 as folded sections. Tasks
 * start from the conversation; the drawer has no add field (owner-picked direction B, bdbb65f0f).
 */
export function TasksPanel({
  entries,
  folds,
  onToggleFold,
  questions,
  projectId,
  now,
  openThreadId = null,
  dockedTask = false,
  focusRowOnClose = true,
  returnedTaskId = null,
  onOpenThread,
  onOpenQuestion,
  query,
  helperSessions = [],
  onOpenHelper,
  readOnly = false,
  active = true,
}: TasksPanelProps) {
  const { t } = useI18n();
  const groups = bySection(entries);
  const listed = new Map(entries.map((entry) => [entry.todo.id, entry.todo]));
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const selectedTodos = entries
    .filter((entry) => picked.has(entry.todo.id) && canMarkDone(entry.todo))
    .map((entry) => entry.todo);
  const clearPicked = () => setPicked(new Set());
  const togglePicked = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  useEffect(() => {
    if (!active) setPicked((prev) => (prev.size === 0 ? prev : new Set()));
  }, [active]);
  useKeyCommand('tasks.clearPicks', () => setPicked(new Set()), active && selectedTodos.length > 0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const prevOpenThreadIdRef = useRef<string | null>(openThreadId);
  useEffect(() => {
    if (dockedTask) {
      const closedId = prevOpenThreadIdRef.current;
      prevOpenThreadIdRef.current = openThreadId;
      if (closedId === null || openThreadId !== null || !focusRowOnClose) return;
      const row = listRef.current?.querySelector<HTMLElement>(
        `[data-flip-id="${CSS.escape(closedId)}"] [data-slot="task-row"]`,
      );
      if (row == null) return;
      row.scrollIntoView({ block: 'nearest' });
      row.focus({ preventScroll: true });
      return;
    }
    prevOpenThreadIdRef.current = openThreadId;
    if (returnedTaskId === null) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-flip-id="${CSS.escape(returnedTaskId)}"] [data-slot="task-row"]`,
    );
    if (row == null) return;
    row.scrollIntoView({ block: 'nearest' });
    row.focus({ preventScroll: true });
  }, [dockedTask, focusRowOnClose, openThreadId, returnedTaskId]);
  useEffect(() => {
    const list = listRef.current;
    if (!dockedTask || openThreadId === null || list === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const rows = [...list.querySelectorAll<HTMLElement>('[data-thread-row]')];
      const at = rows.findIndex((row) => row.contains(event.target as Node));
      const next = at === -1 ? undefined : rows[at + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next === undefined) return;
      event.preventDefault();
      next.focus();
      next.click();
    };
    list.addEventListener('keydown', onKey);
    return () => list.removeEventListener('keydown', onKey);
  }, [dockedTask, openThreadId]);
  const { live: connected, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [archivingFailed, setArchivingFailed] = useState(false);
  const archiveAllFailed = async () => {
    if (readOnly) return;
    const failedTodos = groups.failed.map((entry) => entry.todo);
    if (failedTodos.length === 0 || archivingFailed) return;
    if (!connected) {
      blockDemoWrite();
      return;
    }
    setArchivingFailed(true);
    try {
      const results = await Promise.allSettled(
        failedTodos.map((todo) =>
          mutations.setTodoArchived.mutateAsync({ id: todo.id, archived: true }),
        ),
      );
      const succeeded = failedTodos.filter((_, index) => results[index]?.status === 'fulfilled');
      if (succeeded.length > 0) {
        toastSuccess(t('已归档 {n} 个失败任务', { n: succeeded.length }), {
          label: t('撤销'),
          onClick: () => {
            void Promise.allSettled(
              succeeded.map((todo) =>
                mutations.setTodoArchived.mutateAsync({ id: todo.id, archived: false }),
              ),
            ).then((undoResults) => {
              if (undoResults.some((result) => result.status === 'rejected')) {
                toastError(t('无法撤销归档。'), null);
              }
            });
          },
        });
      }
      if (succeeded.length < failedTodos.length) {
        toastError(t('无法归档任务。'), null);
      }
    } finally {
      setArchivingFailed(false);
    }
  };
  const { search } = useLocation();
  const projects = useProjects(teamId, connected, { includeArchived: true }).data;
  const fixtureProjectNames = useMemo(
    () => (connected ? undefined : resolveScenario(new URLSearchParams(search)).projectNames),
    [connected, search],
  );
  const projectNameOf = (id: string | null | undefined) => {
    if (id == null) return undefined;
    return connected ? projects?.find((p) => p.id === id)?.name : fixtureProjectNames?.[id];
  };
  const ambiguous = titlesNeedingProject(entries);
  const rowPlace = (entry: TaskEntry) => {
    if (!connected || projectId !== null) return undefined;
    const name = projects?.find((p) => p.id === entry.todo.projectId)?.name;
    return name === undefined ? undefined : { name, shown: ambiguous.has(entry.todo.title) };
  };
  const moved = useMoved(entries, query === undefined || !query.isPending);
  const received = (section: TaskSection) =>
    groups[section].some((entry) => moved.has(entry.todo.id));
  const helpersByParent = groupHelpersByParent(helperSessions);
  const row = (entry: TaskEntry) => {
    const parentSessionId = oarSessionIdOfTodo(entry.todo);
    const rowHelpers = parentSessionId === null ? [] : (helpersByParent.get(parentSessionId) ?? []);
    return (
      <div key={entry.todo.id} data-flip-id={entry.todo.id}>
        <PanelTaskRow
          entry={entry}
          entries={entries}
          lookup={(id) => listed.get(id)}
          place={rowPlace(entry)}
          projectName={projectNameOf(entry.todo.projectId)}
          moved={moved.has(entry.todo.id)}
          selected={picked.has(entry.todo.id)}
          selectionActive={picked.size > 0}
          open={dockedTask ? entry.todo.id === openThreadId : entry.todo.id === returnedTaskId}
          onToggle={() => togglePicked(entry.todo.id)}
          now={now}
          onOpenThread={onOpenThread}
          onOpenQuestion={onOpenQuestion}
          helpers={rowHelpers}
          onOpenHelper={onOpenHelper}
          readOnly={readOnly}
        />
      </div>
    );
  };
  const questionCopy = questionRowCopy();
  const matchedExecutions = new Map<string, TodoExecution | undefined>(
    questions.map((question) => [
      question.requestId,
      question.execution ?? quotedTodoExecutionForQuestion(question, entries),
    ]),
  );
  const needsCoordinatorFallback =
    connected &&
    questions.some((question) => matchedExecutions.get(question.requestId) === undefined);
  const chiefActor = useChief(teamId, needsCoordinatorFallback).data?.agentActor ?? null;
  const coordinatorFallbackExecution: TodoExecution | undefined =
    chiefActor != null &&
    (chiefActor.modelId != null || chiefActor.provider != null || chiefActor.machineId != null)
      ? {
          ...(chiefActor.modelId != null ? { modelId: chiefActor.modelId } : {}),
          ...(chiefActor.provider != null ? { provider: chiefActor.provider } : {}),
          ...(chiefActor.machineId != null ? { machineId: chiefActor.machineId } : {}),
        }
      : undefined;
  const questionRows = questions.map((question) => {
    const qProjectName = projectNameOf(question.projectId);
    const questionText = question.text === '' ? t('Coordinator 在等你回答') : question.text;
    const questionExecution =
      matchedExecutions.get(question.requestId) ?? coordinatorFallbackExecution;
    return (
      <TaskRow
        key={question.requestId}
        title={question.header}
        glyph="question"
        word={t(questionCopy.word)}
        what={questionText}
        where={questionCopy.where === null ? null : t(questionCopy.where)}
        age={relativeTime(question.createdAt, now, t)}
        stamp={compactAge(question.createdAt, now)}
        waiting
        why={t('Coordinator 在问你，到对话里回答')}
        check="none"
        hoverCard={questionHoverCardData(question, entries, {
          now,
          projectName: qProjectName,
          questionText,
          coordinatorExecution: questionExecution,
        })}
        onOpen={() => onOpenQuestion(question)}
      />
    );
  });
  const count = (section: ActiveSection) =>
    groups[section].length + (section === 'needs_input' ? questions.length : 0);
  const nothingAtAll = entries.length === 0 && questions.length === 0;
  const activeCount = ACTIVE_SECTIONS.reduce((sum, section) => sum + count(section), 0);
  const flipSignature = `${folds.up_next}:${folds.resolved}:${entries.map((entry) => `${entry.todo.id}:${entry.section}`).join(',')}`;
  useListFlip(listRef, flipSignature, projectId ?? 'all');
  const note = (text: string) => (
    <p className="m-0 flex h-8 items-center px-3 text-ui text-content-secondary">{text}</p>
  );

  return (
    <div ref={listRef} className="flex flex-col gap-3 px-2 pt-1 pb-4">
      <QueryBoundary
        query={query}
        isEmpty={false}
        errorWins={nothingAtAll}
        active={active}
        loadingLabel={t('正在加载任务')}
        skeleton={<TasksSkeleton />}
        errorTitle={t('任务未能加载')}
        empty={null}
      >
        {activeCount > 0 && (
          <div className="flex flex-col gap-2">
            {ACTIVE_SECTIONS.map((section) => {
              const n = count(section);
              if (n === 0) return null;
              return (
                <section
                  key={section}
                  data-testid="tasks-section"
                  data-section={section}
                  className={ROW_STACK}
                >
                  <SectionHeader
                    section={section}
                    count={n}
                    flash={received(section)}
                    action={
                      !readOnly && section === 'failed' ? (
                        <Button
                          variant="ghost"
                          size="xs"
                          data-testid="failed-archive-all"
                          disabled={archivingFailed}
                          onClick={() => void archiveAllFailed()}
                          className="h-6 px-2 text-caption font-normal text-content-secondary hover:text-foreground max-sm:h-11 pointer-coarse:h-11"
                        >
                          {t('全部归档')}
                        </Button>
                      ) : null
                    }
                  />
                  {section === 'needs_input' && questionRows}
                  {groups[section].map(row)}
                </section>
              );
            })}
          </div>
        )}
        <div className={ROW_STACK}>
          <FoldSection
            testId="details-fold-next"
            section="up_next"
            label={t('接下来')}
            count={groups.up_next.length}
            flash={received('up_next')}
            open={folds.up_next}
            onToggle={() => onToggleFold('up_next')}
          >
            {groups.up_next.length > 0 ? groups.up_next.map(row) : note(t('接下来没有安排'))}
          </FoldSection>
          <FoldSection
            testId="details-fold-done"
            section="resolved"
            label={t('已完成')}
            count={groups.resolved.length}
            flash={received('resolved')}
            open={folds.resolved}
            onToggle={() => onToggleFold('resolved')}
          >
            {groups.resolved.length > 0 ? groups.resolved.map(row) : note(t('暂无已完成的任务'))}
          </FoldSection>
        </div>
      </QueryBoundary>
      {!readOnly && selectedTodos.length > 0 && (
        <SelectionBar
          todos={selectedTodos}
          onClear={clearPicked}
          onKeepFailed={(ids) => setPicked(new Set(ids))}
        />
      )}
    </div>
  );
}
