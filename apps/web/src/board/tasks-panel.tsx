import { IN_PROGRESS_PHASES, type OarSession, type TaskShipConflictReason } from '@cairn/shared';
import { cn } from 'cn';
import { Archive, ArrowUpRight, ChevronRight, CircleCheck, RotateCw, X } from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { useApiMutations, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import type { PendingMergeItem } from '../chief/chief-delivery.js';
import { hasSwarmActivity, SwarmRowBadge } from '../chief/swarm-capsule.js';
import { useListFlip } from '../components/continuity-motion.js';
import { RollNumber } from '../components/growth.js';
import { ICON_BTN, ICON_BTN_ICON, IconTooltip } from '../components/icon-tooltip.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { TaskRelationLine } from '../components/thread/task-relation-line.js';
import { TaskRow } from '../components/thread/task-row.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { shipOarSession, taskShipConflictOf } from '../oar/api.js';
import { groupHelpersByParent } from '../oar/helper-sessions.js';
import { HelperSubRows } from '../oar/helper-sub-rows.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import { toastArchived } from './archive-toast.js';
import { DRAWER_ROW, DRAWER_SECTION_LABEL, ROW_STACK } from './drawer-rows.js';
import { compactAge, relativeTime, shortDate } from './rel-time.js';
import { StopAndDoneConfirm } from './stop-and-done-confirm.js';
import { TaskRowMenu } from './task-row-menu.js';
import { FINAL_SHIP_CONFLICTS, SHIP_CONFLICT_WORDS, ShipStateIcon } from './task-ship.js';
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
          <Skeleton className={cn(SKELETON_BAR, 'size-(--mark-size) rounded-(--radius-mark)')} />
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
          <RingSpinner className="size-4" />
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
  moved,
  selected,
  open: expanded,
  onToggle,
  now,
  onOpenThread,
  onOpenBoard,
  helpers = [],
  onOpenHelper,
  readOnly = false,
}: {
  selected: boolean;
  open: boolean;
  onToggle: () => void;
  entry: TaskEntry;
  entries: readonly TaskEntry[];
  lookup: (id: string) => TaskEntry['todo'] | undefined;
  place: { name: string; shown: boolean } | undefined;
  moved: boolean;
  now: number;
  onOpenThread: (id: string) => void;
  onOpenBoard?: ((id: string) => void) | undefined;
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
  const swarmNode = hasSwarmActivity(entry.todo.swarm) ? (
    <SwarmRowBadge todoId={entry.todo.id} swarm={entry.todo.swarm} onOpenBoard={onOpenBoard} />
  ) : null;
  const below =
    relationNode === null && helperNode === null && swarmNode === null ? null : (
      <>
        {swarmNode}
        {relationNode}
        {helperNode}
      </>
    );
  const showWhat =
    entry.section === 'failed' ||
    entry.todo.waitingOn != null ||
    (entry.section === 'working' && (entry.todo.retry != null || entry.todo.quotaWait != null));
  const open = () => onOpenThread(entry.todo.id);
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
                className="size-6 text-content-secondary hover:text-foreground pointer-coarse:size-9"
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
                className="size-6 text-content-secondary hover:text-foreground pointer-coarse:size-9"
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
        what={t(copy.what.key, copy.what.params)}
        where={copy.where === null ? null : t(copy.where)}
        age={relativeTime(entry.todo.phaseAt, now, t)}
        stamp={compactAge(entry.todo.phaseAt, now)}
        {...(entry.section === 'resolved' ? { date: shortDate(entry.todo.phaseAt, t) } : {})}
        waiting={copy.waiting}
        showWhat={showWhat}
        {...(place !== undefined ? { place } : {})}
        muted={entry.section === 'resolved'}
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
        onOpen={open}
        open={expanded}
        grow={moved}
      />
      {dialogs}
    </>
  );
}

function PendingMergeRow({
  item,
  now,
  onJumpToMessage,
  onOpenThread,
  onFixtureShip,
  readOnly = false,
}: {
  item: PendingMergeItem;
  now: number;
  onJumpToMessage?: ((messageId: string) => void) | undefined;
  onOpenThread: (id: string) => void;
  onFixtureShip?: ((todoId: string, target: string | null) => void) | undefined;
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const [pressed, setPressed] = useState<{ shipAt: number | null } | null>(null);
  const moment = `${item.shipAt ?? ''}:${item.running}:${item.view.state}`;
  const [refusal, setRefusal] = useState<{ reason: TaskShipConflictReason; moment: string } | null>(
    null,
  );
  const refused = refusal !== null && refusal.moment === moment ? refusal.reason : null;
  const pending =
    pressed !== null &&
    pressed.shipAt === item.shipAt &&
    (item.view.state === 'ready' || item.view.state === 'failed');
  const busy = pending || item.view.state === 'shipping';
  const waiting = item.running && !busy;
  const target = 'target' in item.view ? item.view.target : null;
  const showShip = !(refused !== null && FINAL_SHIP_CONFLICTS.has(refused));

  const pressShip = () => {
    if (waiting || busy) return;
    setRefusal(null);
    setPressed({ shipAt: item.shipAt });
    if (!live && onFixtureShip !== undefined) {
      onFixtureShip(item.todo.id, target);
      return;
    }
    shipOarSession(item.sessionId).then(
      () => undefined,
      (error: unknown) => {
        setPressed(null);
        const reason = taskShipConflictOf(error);
        if (reason !== null) setRefusal({ reason, moment });
        else toastError(t('未能开始合并，请重试。'), error);
      },
    );
  };

  const subtitle = (() => {
    if (refused !== null && item.view.state !== 'shipping') return t(SHIP_CONFLICT_WORDS[refused]);
    if (item.view.state === 'shipping') {
      return target === null ? t('正在合并') : t('正在合并到 {target}', { target });
    }
    if (item.view.state === 'failed') {
      return (
        item.view.reason ?? (target === null ? t('未能合并') : t('未能合并到 {target}', { target }))
      );
    }
    return target === null ? t('可合并') : t('合并到 {target}', { target });
  })();

  const jump = () => {
    if (item.deliveryMessageId !== null && onJumpToMessage !== undefined) {
      onJumpToMessage(item.deliveryMessageId);
      return;
    }
    onOpenThread(item.todo.id);
  };

  return (
    <div
      data-testid="tasks-pending-merge-row"
      data-todo-id={item.todo.id}
      data-state={item.view.state}
      className="group/merge flex min-h-11 w-full items-center gap-2 rounded-(--radius-control) px-2.5 py-1.5 transition-colors hover:bg-(--menu-hover)"
    >
      <button
        type="button"
        data-testid="tasks-pending-merge-jump"
        onClick={jump}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {busy ? (
          <RingSpinner className="size-4 flex-none" />
        ) : (
          <ShipStateIcon state={item.view.state} />
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui font-medium text-foreground">{item.todo.title}</span>
          <span
            className={cn(
              'truncate text-caption tabular-nums',
              item.view.state === 'failed' ? 'text-destructive' : 'text-content-secondary',
            )}
          >
            {subtitle} · {compactAge(item.todo.phaseAt, now)}
          </span>
        </span>
      </button>
      <div className="flex flex-none items-center gap-1">
        <IconTooltip
          label={t('打开任务：{title}', { title: item.todo.title })}
          side="top"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="tasks-pending-merge-open"
              aria-label={t('打开任务：{title}', { title: item.todo.title })}
              onClick={() => onOpenThread(item.todo.id)}
              className="size-7 text-content-secondary hover:text-foreground pointer-coarse:size-11"
            />
          }
        >
          <ArrowUpRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </IconTooltip>
        {showShip && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="tasks-pending-merge-ship"
            aria-disabled={busy || waiting || undefined}
            aria-busy={busy || undefined}
            onClick={pressShip}
            className={cn(
              'h-7 flex-none rounded-full px-2.5 text-caption font-medium pointer-coarse:h-11',
              (busy || waiting) &&
                'cursor-default bg-secondary/50 text-content-faint hover:bg-secondary/50 active:bg-secondary/50',
            )}
          >
            {busy && <RingSpinner data-icon="inline-start" />}
            {busy ? t('正在合并') : item.view.state === 'failed' ? t('重试') : t('合并')}
          </Button>
        )}
      </div>
    </div>
  );
}

export interface TasksPanelProps {
  entries: readonly TaskEntry[];
  questions: readonly StandaloneQuestion[];
  projectId: string | null;
  now: number;
  openThreadId?: string | null;
  onOpenThread: (id: string) => void;
  onOpenBoard?: ((id: string) => void) | undefined;
  onOpenQuestion: (question: QuestionTarget) => void;
  query?: QueryLike;
  helperSessions?: readonly OarSession[] | undefined;
  onOpenHelper?: ((helper: OarSession, parentTodo: TaskEntry['todo']) => void) | undefined;
  readOnly?: boolean;
  pendingMerges?: readonly PendingMergeItem[];
  onJumpToMessage?: ((messageId: string) => void) | undefined;
  onFixtureShip?: ((todoId: string, target: string | null) => void) | undefined;
}

/**
 * The drawer's 详情 tab (plan S7): what is active now in Duet order, then 接下来 and 已完成 as folded sections. Tasks
 * start from the conversation; the drawer has no add field (owner-picked direction B, bdbb65f0f).
 */
export function TasksPanel({
  entries,
  questions,
  projectId,
  now,
  openThreadId = null,
  onOpenThread,
  onOpenBoard,
  onOpenQuestion,
  query,
  helperSessions = [],
  onOpenHelper,
  readOnly = false,
  pendingMerges = [],
  onJumpToMessage,
  onFixtureShip,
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
  useKeyCommand('tasks.clearPicks', () => setPicked(new Set()), picked.size > 0);
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const list = listRef.current;
    if (openThreadId === null || list === null) return;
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
  }, [openThreadId]);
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
  const projects = useProjects(teamId, connected && projectId === null).data;
  const ambiguous = titlesNeedingProject(entries);
  const rowPlace = (entry: TaskEntry) => {
    if (projectId !== null) return undefined;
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
          moved={moved.has(entry.todo.id)}
          selected={picked.has(entry.todo.id)}
          open={entry.todo.id === openThreadId}
          onToggle={() => togglePicked(entry.todo.id)}
          now={now}
          onOpenThread={onOpenThread}
          onOpenBoard={onOpenBoard}
          helpers={rowHelpers}
          onOpenHelper={onOpenHelper}
          readOnly={readOnly}
        />
      </div>
    );
  };
  const questionCopy = questionRowCopy();
  const questionRows = questions.map((question) => (
    <TaskRow
      key={question.requestId}
      title={question.header}
      glyph="question"
      word={t(questionCopy.word)}
      what={question.text === '' ? t('Coordinator 在等你回答') : question.text}
      where={questionCopy.where === null ? null : t(questionCopy.where)}
      age={relativeTime(question.createdAt, now, t)}
      stamp={compactAge(question.createdAt, now)}
      waiting
      why={t('Coordinator 在问你，到对话里回答')}
      check="none"
      onOpen={() => onOpenQuestion(question)}
    />
  ));
  const count = (section: ActiveSection) =>
    groups[section].length + (section === 'needs_input' ? questions.length : 0);
  const nothingAtAll = entries.length === 0 && questions.length === 0;
  const activeCount = ACTIVE_SECTIONS.reduce((sum, section) => sum + count(section), 0);
  const [foldNextOpen, setFoldNextOpen] = useState(false);
  const [foldDoneOpen, setFoldDoneOpen] = useState(false);
  const flipSignature = `${foldNextOpen}:${foldDoneOpen}:${entries.map((entry) => `${entry.todo.id}:${entry.section}`).join(',')}`;
  useListFlip(listRef, flipSignature, projectId ?? 'all');
  const note = (text: string) => (
    <p className="m-0 flex h-8 items-center px-3 text-ui text-content-secondary">{text}</p>
  );

  const pendingMergeSection = pendingMerges.length > 0 && (
    <section data-testid="tasks-pending-merge" data-section="pending_merge" className={ROW_STACK}>
      <h3 className={DRAWER_SECTION_LABEL}>
        {t('待合并')}
        <span className="tabular-nums text-(--waiting-ink)">{pendingMerges.length}</span>
      </h3>
      {pendingMerges.map((item) => (
        <PendingMergeRow
          key={item.todo.id}
          item={item}
          now={now}
          onJumpToMessage={onJumpToMessage}
          onOpenThread={onOpenThread}
          onFixtureShip={onFixtureShip}
        />
      ))}
    </section>
  );

  return (
    <div ref={listRef} className="flex flex-col gap-3 px-2 pt-1 pb-4">
      <QueryBoundary
        query={query}
        isEmpty={false}
        errorWins={nothingAtAll}
        loadingLabel={t('正在加载任务')}
        skeleton={<TasksSkeleton />}
        errorTitle={t('任务未能加载')}
        empty={null}
      >
        {activeCount > 0 ? (
          <div className="flex flex-col gap-2">
            {ACTIVE_SECTIONS.map((section) => {
              const n = count(section);
              const renderedSection =
                n === 0 ? null : (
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
                            className="h-6 px-2 text-caption font-normal text-content-secondary hover:text-foreground"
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
              if (section === 'needs_input') {
                return (
                  <Fragment key={section}>
                    {renderedSection}
                    {pendingMergeSection}
                  </Fragment>
                );
              }
              return renderedSection;
            })}
          </div>
        ) : (
          <>
            {note(t('现在没有进行中的任务'))}
            {pendingMergeSection}
          </>
        )}
        <div className={ROW_STACK}>
          <FoldSection
            testId="details-fold-next"
            section="up_next"
            label={t('接下来')}
            count={groups.up_next.length}
            flash={received('up_next')}
            open={foldNextOpen}
            onToggle={() => setFoldNextOpen((prev) => !prev)}
          >
            {groups.up_next.length > 0 ? groups.up_next.map(row) : note(t('接下来没有安排'))}
          </FoldSection>
          <FoldSection
            testId="details-fold-done"
            section="resolved"
            label={t('已完成')}
            count={groups.resolved.length}
            flash={received('resolved')}
            open={foldDoneOpen}
            onToggle={() => setFoldDoneOpen((prev) => !prev)}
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
