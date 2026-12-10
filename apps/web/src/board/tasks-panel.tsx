import { IN_PROGRESS_PHASES } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, CircleCheck, Plus, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { useApiMutations, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useListFlip } from '../components/continuity-motion.js';
import { RollNumber } from '../components/growth.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { TaskRelationLine } from '../components/thread/task-relation-line.js';
import { TaskRow } from '../components/thread/task-row.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Separator } from '../components/ui/separator.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import { newTaskRequest } from './open-composer.js';
import { compactAge, relativeTime, shortDate } from './rel-time.js';
import { StopAndDoneConfirm } from './stop-and-done-confirm.js';
import { TaskRowMenu } from './task-row-menu.js';
import { TasksAddInput } from './tasks-add-input.js';
import type { TaskAddProjectChoice } from './tasks-add-model.js';
import { TasksEmpty } from './tasks-empty.js';
import { TasksScheduleList } from './tasks-schedule-list.js';
import {
  ACTIVE_SECTIONS,
  type ActiveSection,
  bySection,
  deadEndBlockers,
  glyphOf,
  isWaiting,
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
import { TASKS_TAB_PARAM } from './work-panel.js';

export type TasksTab = 'active' | 'next' | 'scheduled' | 'resolved';

export type TaskAddOutcome = 'saved' | 'started' | 'sent';

export const PANEL_HEAD = 'gap-0.5 pr-4 pl-4';
export const PANEL_HEAD_BUTTON = 'size-9 text-foreground pointer-coarse:size-11 [&_svg]:size-5.5';
export const PANEL_TITLE = 'text-heading font-title';
const PANEL_TABS = 'h-7.5 gap-0.5 group-data-horizontal/tabs:h-7.5';
const PANEL_TAB =
  'h-7.5 px-2.5 text-ui text-foreground data-active:font-normal dark:text-foreground';

const SKELETON_BAR = 'animate-none rounded-sm bg-border';

function TasksSkeleton() {
  return (
    <div data-testid="tasks-skeleton" aria-hidden="true" className="flex flex-col gap-0.5">
      <div className="flex h-8 items-center px-2.5">
        <Skeleton className={`h-3 w-14 ${SKELETON_BAR}`} />
      </div>
      {[0.6, 0.45, 0.7].map((width) => (
        <div key={width} className="flex h-11.5 items-center gap-4 px-2.5">
          <span className="flex size-7 flex-none items-center justify-center">
            <Skeleton className={`size-4 rounded-full ${SKELETON_BAR}`} />
          </span>
          <Skeleton className={`h-3 ${SKELETON_BAR}`} style={{ width: `${width * 100}%` }} />
        </div>
      ))}
    </div>
  );
}

const MOVE_FRESH_MS = 1500;

const TASKS_TABS: readonly TasksTab[] = ['active', 'next', 'scheduled', 'resolved'];

const TASKS_TAB_STORAGE_KEY = 'cairn.tasks-tab';

function storedTasksTab(): TasksTab | null {
  let stored: string | null = null;
  try {
    stored = safeLocalStorage()?.getItem(TASKS_TAB_STORAGE_KEY) ?? null;
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  return TASKS_TABS.find((tab) => tab === stored) ?? null;
}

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
}: {
  section: TaskSection;
  count: number;
  flash?: boolean;
}) {
  const { t } = useI18n();
  const accent = isWaiting(section);
  return (
    <h3 className="m-0 flex h-8 items-center gap-2 px-2.5 text-ui font-normal text-foreground">
      {t(SECTION_LABEL[section])}
      <span
        key={flash ? count : undefined}
        data-flash={flash ? '' : undefined}
        className={cn(
          'tabular-nums',
          accent ? 'text-(--waiting-ink)' : 'text-content-tertiary',
          flash && 'grow-flash',
        )}
      >
        {count}
      </span>
    </h3>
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
    setConfirming(false);
    if (!live) {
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
    }
  };
  const running = todos.some((todo) =>
    (IN_PROGRESS_PHASES as readonly string[]).includes(todo.phase),
  );
  const selectedParts = t('已选 {n} 个', { n: '__COUNT__' }).split('__COUNT__');
  return (
    <div
      data-slot="tasks-selection-bar"
      className="dock-enter sticky bottom-2 z-10 mx-auto mt-auto flex h-11 w-fit items-center rounded-xl bg-foreground px-1.5 text-ui text-background shadow-(--e3)"
    >
      <span className="px-3 text-background/60 tabular-nums">
        {selectedParts[0]}
        <RollNumber value={todos.length} />
        {selectedParts[1] ?? ''}
      </span>
      <Separator orientation="vertical" className="h-5 self-auto bg-background/20" />
      <Button
        variant="ghost"
        data-testid="tasks-selection-resolve"
        disabled={resolving}
        onClick={() => (running ? setConfirming(true) : void resolve())}
        className="h-8 gap-2 px-3 text-ui text-background hover:bg-background/12 hover:text-background dark:hover:bg-background/12"
      >
        {resolving ? (
          <RingSpinner className="size-4" />
        ) : (
          <CircleCheck aria-hidden className="size-5" />
        )}
        {t('完成')}
      </Button>
      <Separator orientation="vertical" className="h-5 self-auto bg-background/20" />
      <IconTooltip
        label={t('取消选择')}
        trigger={
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('取消选择')}
            onClick={onClear}
            className="size-8 text-background hover:bg-background/12 hover:text-background dark:hover:bg-background/12"
          />
        }
      >
        <X aria-hidden className="size-5" />
      </IconTooltip>
      <StopAndDoneConfirm
        open={confirming}
        onClose={() => setConfirming(false)}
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
}) {
  const { t } = useI18n();
  const { markDone, dialogs } = useMarkDone(entry.todo);
  const copy: TaskRowCopy = taskRowCopy(entry, undefined, lookup);
  const relationLinks = taskRelationLinks(entry.todo, entries);
  const below =
    relationLinks.length === 0 ? null : (
      <TaskRelationLine links={relationLinks} onOpenThread={onOpenThread} />
    );
  const showWhat =
    entry.todo.waitingOn != null ||
    (entry.section === 'working' && (entry.todo.retry != null || entry.todo.quotaWait != null));
  const open = () => onOpenThread(entry.todo.id);
  const unfinishable = canMarkDone(entry.todo) ? null : unfinishableLead(entry.todo);
  return (
    <>
      <TaskRow
        title={entry.todo.title}
        glyph={unfinishable?.glyph ?? glyphOf(entry)}
        {...(unfinishable === null ? {} : { why: t(unfinishable.why) })}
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
          unfinishable === null
            ? {
                label: t('选择：{title}', { title: entry.todo.title }),
                checked: selected,
                onCheck: onToggle,
              }
            : 'none'
        }
        menu={
          <TaskRowMenu
            todo={entry.todo}
            deadEndBlockers={deadEndBlockers(entry.todo, lookup)}
            onOpen={open}
            onMarkDone={markDone}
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

export interface TasksPanelProps {
  entries: readonly TaskEntry[];
  questions: readonly StandaloneQuestion[];
  projectId: string | null;
  now: number;
  onClose: () => void;
  openThreadId?: string | null;
  onOpenThread: (id: string) => void;
  onOpenQuestion: (question: QuestionTarget) => void;
  onAddTask: (
    text: string,
    machineId: string | null,
    targetProjectId: string | null,
    start: boolean,
  ) => Promise<TaskAddOutcome>;
  machines: readonly MachineRow[];
  projects?: readonly TaskAddProjectChoice[];
  defaultProjectId?: string | null;
  addBlocked?: string | null;
  query?: QueryLike;
  hosted?: boolean;
  cleanDetails?: boolean;
}

export function TasksPanel({
  entries,
  questions,
  projectId,
  now,
  onClose,
  openThreadId = null,
  onOpenThread,
  onOpenQuestion,
  onAddTask,
  machines,
  projects: projectChoices,
  defaultProjectId = null,
  addBlocked = null,
  query,
  hosted = false,
  cleanDetails = false,
}: TasksPanelProps) {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedToScheduled = searchParams.get(TASKS_TAB_PARAM) === 'scheduled';
  const [chosenTab, setChosenTab] = useState<TasksTab | null>(storedTasksTab);
  const tabChoices = useRef(0);
  const chooseTab = (next: TasksTab) => {
    tabChoices.current += 1;
    setChosenTab(next);
    safeSetItem(TASKS_TAB_STORAGE_KEY, next);
  };
  const [adding, setAdding] = useState(false);
  const newTaskRef = useRef<HTMLButtonElement | null>(null);
  const wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !adding) newTaskRef.current?.focus();
    wasAdding.current = adding;
  }, [adding]);
  const newTaskAt = newTaskRequest(useLocation().state);
  useEffect(() => {
    if (newTaskAt !== null) setAdding(true);
  }, [newTaskAt]);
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
    if (picked.size === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPicked(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picked.size]);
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
  const projects = useProjects(teamId, connected && projectId === null).data;
  const ambiguous = titlesNeedingProject(entries);
  const placeOf = (entry: TaskEntry) =>
    projectId === null ? projects?.find((p) => p.id === entry.todo.projectId)?.name : undefined;
  const rowPlace = (entry: TaskEntry) => {
    const name = placeOf(entry);
    return name === undefined ? undefined : { name, shown: ambiguous.has(entry.todo.title) };
  };
  const moved = useMoved(entries, query === undefined || !query.isPending);
  const received = (section: TaskSection) =>
    groups[section].some((entry) => moved.has(entry.todo.id));
  const row = (entry: TaskEntry) => (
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
      />
    </div>
  );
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
  const loaded = query === undefined || !query.isPending;
  const openingTab: TasksTab = activeCount === 0 && groups.up_next.length > 0 ? 'next' : 'active';
  useEffect(() => {
    if (chosenTab === null && loaded) setChosenTab(openingTab);
  }, [chosenTab, loaded, openingTab]);
  const tab = linkedToScheduled ? 'scheduled' : (chosenTab ?? openingTab);
  const flipSignature = `${tab}:${entries.map((entry) => `${entry.todo.id}:${entry.section}`).join(',')}`;
  useListFlip(listRef, flipSignature);
  const addAction = adding ? null : (
    <Button variant="secondary" size="sm" onClick={() => setAdding(true)}>
      {t('添加任务')}
    </Button>
  );
  const activeEmpty =
    groups.up_next.length > 0 ? (
      <TasksEmpty
        title={t('现在没有进行中的任务')}
        hint={t('接下来有 {n} 个任务在排队', { n: groups.up_next.length })}
        action={
          <Button variant="secondary" size="sm" onClick={() => chooseTab('next')}>
            {t('查看接下来')}
          </Button>
        }
      />
    ) : (
      <TasksEmpty
        title={t(nothingAtAll ? '现在没有任务' : '现在没有进行中的任务')}
        action={addAction}
      />
    );
  const active =
    activeCount === 0 ? (
      activeEmpty
    ) : (
      <div className="flex flex-col gap-2">
        {ACTIVE_SECTIONS.map((section) => {
          const n = count(section);
          if (n === 0) return null;
          return (
            <section
              key={section}
              data-testid="tasks-section"
              data-section={section}
              className="flex flex-col gap-0.5"
            >
              <SectionHeader section={section} count={n} flash={received(section)} />
              {section === 'needs_input' && questionRows}
              {groups[section].map(row)}
            </section>
          );
        })}
      </div>
    );
  const listOf = (section: 'up_next' | 'resolved', emptyState: ReactNode) =>
    groups[section].length === 0 ? (
      emptyState
    ) : (
      <section data-testid="tasks-section" data-section={section} className="flex flex-col gap-0.5">
        <SectionHeader section={section} count={groups[section].length} flash={received(section)} />
        {groups[section].map(row)}
      </section>
    );
  const body =
    tab === 'active'
      ? active
      : tab === 'next'
        ? listOf('up_next', <TasksEmpty title={t('接下来没有安排')} action={addAction} />)
        : listOf('resolved', <TasksEmpty title={t('暂无已完成的任务')} action={null} />);
  const newTaskButton = (
    <IconTooltip
      label={addBlocked ?? t('新任务')}
      side="bottom"
      trigger={
        <Button
          ref={newTaskRef}
          variant="ghost"
          size="icon"
          data-testid="tasks-new"
          aria-pressed={adding}
          aria-disabled={addBlocked !== null || undefined}
          onClick={() => {
            if (addBlocked === null) setAdding((v) => !v);
          }}
          className={cn(
            hosted
              ? 'size-8 text-content-secondary hover:text-foreground [&_svg]:size-4.5'
              : PANEL_HEAD_BUTTON,
            'aria-pressed:bg-(--hover-1) aria-pressed:text-foreground',
          )}
        />
      }
    >
      <Plus aria-hidden className={hosted ? 'size-4.5' : 'size-5.5'} strokeWidth={1.75} />
    </IconTooltip>
  );
  const tabsControl = (
    <SegmentedTabs
      quiet
      className={PANEL_TABS}
      optionHandle={PANEL_TAB}
      value={tab}
      onPick={chooseTab}
      onChange={(next) => {
        chooseTab(next);
        clearPicked();
        if (linkedToScheduled)
          setSearchParams(
            (params) => {
              params.delete(TASKS_TAB_PARAM);
              return params;
            },
            { replace: true },
          );
      }}
      options={[
        { value: 'active', label: t('进行中') },
        { value: 'next', label: t('接下来') },
        { value: 'scheduled', label: t('定时') },
        { value: 'resolved', label: t('已完成') },
      ]}
    />
  );
  const [foldNextOpen, setFoldNextOpen] = useState(false);
  const [foldDoneOpen, setFoldDoneOpen] = useState(false);

  if (hosted && cleanDetails) {
    return (
      <div ref={listRef} className="flex flex-col gap-2 px-3 pt-1 pb-4">
        <QueryBoundary
          query={query}
          isEmpty={false}
          loadingLabel={t('正在加载任务')}
          skeleton={<TasksSkeleton />}
          errorTitle={t('任务未能加载')}
          empty={null}
        >
          {activeCount > 0 ? (
            active
          ) : (
            <p className="m-0 px-2 py-2 text-center text-meta text-content-tertiary">
              {t('现在没有进行中的任务')}
            </p>
          )}

          <section
            data-testid="details-fold-next"
            className="mt-1 flex flex-col rounded-xl border border-border bg-card/50"
          >
            <button
              type="button"
              data-testid="details-fold-next-toggle"
              aria-expanded={foldNextOpen}
              onClick={() => setFoldNextOpen((prev) => !prev)}
              className="dusk-press-soft flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border-0 bg-transparent px-3 text-left text-meta text-content-secondary hover:bg-(--menu-hover) hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <ChevronRight
                  className={cn(
                    'size-3.5 transition-transform duration-150',
                    foldNextOpen && 'rotate-90',
                  )}
                />
                <span>{t('接下来')}</span>
              </span>
              <span className="tabular-nums text-content-tertiary">{groups.up_next.length}</span>
            </button>
            {foldNextOpen && (
              <div className="flex flex-col gap-0.5 border-t border-border px-1 py-1.5">
                {groups.up_next.length > 0 ? (
                  groups.up_next.map(row)
                ) : (
                  <p className="m-0 px-2 py-1.5 text-meta text-content-tertiary">
                    {t('接下来没有安排')}
                  </p>
                )}
              </div>
            )}
          </section>

          <section
            data-testid="details-fold-done"
            className="mt-0.5 flex flex-col rounded-xl border border-border bg-card/50"
          >
            <button
              type="button"
              data-testid="details-fold-done-toggle"
              aria-expanded={foldDoneOpen}
              onClick={() => setFoldDoneOpen((prev) => !prev)}
              className="dusk-press-soft flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl border-0 bg-transparent px-3 text-left text-meta text-content-secondary hover:bg-(--menu-hover) hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <ChevronRight
                  className={cn(
                    'size-3.5 transition-transform duration-150',
                    foldDoneOpen && 'rotate-90',
                  )}
                />
                <span>{t('已完成')}</span>
              </span>
              <span className="tabular-nums text-content-tertiary">{groups.resolved.length}</span>
            </button>
            {foldDoneOpen && (
              <div className="flex flex-col gap-0.5 border-t border-border px-1 py-1.5">
                {groups.resolved.length > 0 ? (
                  groups.resolved.map(row)
                ) : (
                  <p className="m-0 px-2 py-1.5 text-meta text-content-tertiary">
                    {t('暂无已完成的任务')}
                  </p>
                )}
              </div>
            )}
          </section>
        </QueryBoundary>
        {selectedTodos.length > 0 && (
          <SelectionBar
            todos={selectedTodos}
            onClear={clearPicked}
            onKeepFailed={(ids) => setPicked(new Set(ids))}
          />
        )}
      </div>
    );
  }

  const content = (
    <>
      {hosted ? (
        <div
          data-testid="tasks-merged-head"
          className="flex h-12 flex-none items-center justify-between gap-2 border-b border-border px-3"
        >
          {tabsControl}
          <div className="flex items-center gap-1">{newTaskButton}</div>
        </div>
      ) : (
        <>
          <SidePanelHead
            closeLabel={t('关闭')}
            onClose={onClose}
            className={PANEL_HEAD}
            closeClassName={PANEL_HEAD_BUTTON}
          >
            <SidePanelTitle className={PANEL_TITLE}>{t('任务')}</SidePanelTitle>
            {newTaskButton}
          </SidePanelHead>
          <div className="flex flex-none px-2 pb-2">{tabsControl}</div>
        </>
      )}
      {adding && addBlocked === null && (
        <TasksAddInput
          machines={machines}
          projects={projectChoices}
          defaultProjectId={defaultProjectId}
          onClose={() => setAdding(false)}
          onSubmit={async (text, machineId, targetProjectId, start) => {
            const choicesAtSubmit = tabChoices.current;
            const outcome = await onAddTask(text, machineId, targetProjectId, start);
            if (outcome !== 'saved') setAdding(false);
            if (outcome !== 'sent' && tabChoices.current === choicesAtSubmit) {
              setChosenTab(outcome === 'started' ? 'active' : 'next');
              if (linkedToScheduled)
                setSearchParams(
                  (params) => {
                    params.delete(TASKS_TAB_PARAM);
                    return params;
                  },
                  { replace: true },
                );
            }
          }}
        />
      )}
      <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-2 pb-4">
        {tab === 'scheduled' ? (
          <TasksScheduleList
            projectId={projectId}
            now={now}
            candidates={entries
              .filter((entry) => entry.todo.archivedAt == null)
              .map((entry) => {
                const place = placeOf(entry);
                return {
                  id: entry.todo.id,
                  title: entry.todo.title,
                  projectId: entry.todo.projectId,
                  ...(place === undefined ? {} : { place }),
                };
              })}
          />
        ) : (
          <QueryBoundary
            query={query}
            isEmpty={nothingAtAll}
            loadingLabel={t('正在加载任务')}
            skeleton={<TasksSkeleton />}
            errorTitle={t('任务未能加载')}
            empty={body}
          >
            {body}
          </QueryBoundary>
        )}
        {tab !== 'scheduled' && selectedTodos.length > 0 && (
          <SelectionBar
            todos={selectedTodos}
            onClear={clearPicked}
            onKeepFailed={(ids) => setPicked(new Set(ids))}
          />
        )}
      </div>
    </>
  );
  if (hosted) return content;
  return (
    <SidePanel label={t('任务')} onDismiss={onClose} phoneTab>
      {content}
    </SidePanel>
  );
}
