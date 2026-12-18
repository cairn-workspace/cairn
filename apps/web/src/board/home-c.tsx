import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CircleAlert,
  MessageSquareWarning,
  PanelRight,
  ScrollText,
} from 'lucide-react';
import {
  type CSSProperties,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { useModelCatalog, useThreadModelControl } from '../api/conversation-model.js';
import { toastCoordinatorNotReady } from '../api/coordinator-not-ready.js';
import { useApiMutations, useArchivedTodos, useMemories, useProjects } from '../api/hooks.js';
import { toDisplayTodo } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../chief/chief-conversation.js';
import {
  CoordinatorGlyph,
  setCoordinatorIcon,
  useCoordinatorIcon,
} from '../chief/chief-status-mark.js';
import { todoGlanceOf } from '../chief/chief-task-refs.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import { offlineCardCovers } from '../chief/coordinator-outage.js';
import { chiefDraftKeys } from '../chief/draft-keys.js';
import { memoriesByLayer } from '../chief/memory-list.js';

const MemoryPanel = retryableLazy(
  () => import('../chief/memory-panel.js').then((m) => ({ default: m.MemoryPanel })),
  { warmup: false },
);

const preloadMemoryPanel = () => {
  void MemoryPanel.preload();
};

import { needsModelSource } from '../chief/model-pane-data.js';
import { QuestionScopeContext } from '../chief/question-pending.js';
import type { ChiefSurface } from '../chief/use-chief-surface.js';
import { useStageEnterTransition } from '../components/continuity-motion.js';
import { ConversationSkeleton } from '../components/conversation-skeleton.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_FRAMED } from '../components/icon-tooltip.js';
import {
  DelayedArtifactFrame,
  DelayedDialogFallback,
  DelayedThreadSkeleton,
} from '../components/loading-frames.js';
import { type QueryLike, queryPhase, withInstanceFailure } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SHEET } from '../components/sheet.js';
import { ProjectGlyph } from '../components/shell/sidebar-project.js';
import {
  SidePanel,
  SidePanelHead,
  SidePanelTitle,
  useSidePanelWidth,
} from '../components/side-panel.js';
import { resolveSidePanelLayout } from '../components/side-panel-width.js';
import { retryableLazy, SubtreeErrorBoundary } from '../components/subtree-error-boundary.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import {
  fixtureProjects as listFixtureProjects,
  setFixtureProjectArchived,
  setFixtureProjectGroup,
  useFixtureArchiveEdits,
  useFixtureGroupEdits,
} from '../fixtures/project-archive-edits.js';
import type { ChiefStreamItem, MachineRow, TodoRecord } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import {
  prefetchProjectSettingsRoute,
  prefetchRunTraceRoute,
  prefetchSettingsShell,
  scheduleWorkbenchChunkWarmup,
} from '../lib/route-prefetch-bus.js';
import { prefetchWorkerSession } from '../oar/prefetch-worker.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import { useThreadPresence } from '../pwa/thread-presence.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import type { TraceScope } from '../runs/run-items.js';
import { useRunTrace } from '../runs/run-trace-api.js';
import { TRACE_NONE, useTraceNav } from '../runs/trace-nav.js';
import { settingsHref } from '../settings/settings-href.js';
import { toastArchived } from './archive-toast.js';
import { ArchivedProjectBar, type ArchivedProjectState } from './archived-project-bar.js';

const ArtifactBody = retryableLazy(
  () => import('./artifact/artifact-panel.js').then((m) => ({ default: m.ArtifactBody })),
  { warmup: false },
);
const ArtifactFocusSwitch = retryableLazy(
  () => import('./artifact/artifact-panel.js').then((m) => ({ default: m.ArtifactFocusSwitch })),
  { warmup: false },
);

import { artifactFromOf, artifactTargetOf } from './artifact/artifact-route.js';
import { useAgentBrowser } from './browser-pane.js';
import { DrawerHead } from './drawer-head.js';
import { DRAWER_ROW, DRAWER_SECTION_LABEL, DRAWER_TAB, ROW_STACK } from './drawer-rows.js';
import type { FileTarget } from './file-pane.js';
import { LoadingComposer } from './loading-composer.js';
import {
  type PanelStateTarget,
  panelStateParams,
  traceConversationSearch,
} from './panel-state-params.js';

const ComputersTab = retryableLazy(
  () => import('./machines-panel.js').then((m) => ({ default: m.ComputersTab })),
  { warmup: false },
);

const preloadComputersTab = () => {
  void ComputersTab.preload();
};

import {
  MAX_MESSAGE_JUMP_PAGES,
  MESSAGE_PARAM,
  messageJumpStep,
  questionHitHref,
} from './message-jump.js';
import { NARROW_ROUND_BTN, NarrowTopControls, useNarrowChrome } from './narrow-chrome.js';
import { composeRequest } from './open-composer.js';
import { OpenTaskContext } from './open-task-context.js';
import {
  DRAWER_SECTION_PANE,
  type DrawerSection,
  drawerSectionOf,
  NARROW_ICON_CLS,
  PhoneTabs,
} from './phone-tabs.js';
import { splitProjectsByArchive, useArchivedProjectIds } from './project-archive.js';
import { ProjectIconPicker } from './project-icon-picker.js';
import { SetupPrompt, type SetupStep, useSetupStep } from './setup-prompt.js';
import { RULED_TITLE_ROW, SheetToolbarSlot } from './sheet-toolbar-slot.js';
import {
  SIDE_PANEL_PANES,
  type SidePanelLifecycleContext,
  type SidePanelPane,
} from './side-panel-panes.js';
import { conversationPanelKey, sidePanelStore } from './side-panel-store.js';
import { SidePanelTabBar } from './side-panel-tab-bar.js';
import { OpenedTaskDrawer } from './task-stream-view.js';
import { TasksPanel, useDetailsListMemory } from './tasks-panel.js';
import { TasksScheduleList } from './tasks-schedule-list.js';
import {
  needsYouBadge,
  type QuestionTarget,
  scopeTasks,
  type TasksView,
  tasksForArchivedProject,
} from './tasks-sections.js';
import { THREAD_PARAM } from './thread-copy.js';
import { useMarkThreadRead } from './use-mark-thread-read.js';
import { useNarrow, usePanelDocked } from './use-narrow.js';
import {
  advancedRouteSync,
  madeListOf,
  PANE_PARAM,
  paneOf,
  TASK_PARAM,
  TASKS_TAB_PARAM,
  urlMemoryDetail,
  type WorkPane,
  WorkPanel,
} from './work-panel.js';

const RunTraceDialog = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceDialog })),
);
const RunTraceView = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceView })),
);

const DRAWER_SECTION_ORDER: readonly DrawerSection[] = ['tasks', 'computer', 'advanced'];

function DelayedComputersFallback() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div
      data-testid="computers-tab-loading"
      aria-busy="true"
      className="flex flex-col gap-3 px-2 pt-1 pb-6"
    >
      <span role="status" className="sr-only">
        {t('正在加载执行机')}
      </span>
      {shown && (
        <>
          <Skeleton className="aspect-[16/10] w-full rounded-(--radius-sheet)" />
          <Skeleton className="h-8 w-36" />
          <Skeleton className="h-8 w-full" />
        </>
      )}
    </div>
  );
}

function DelayedArtifactSwitchFallback() {
  const { t } = useI18n();
  const shown = useDelayedLoading(true);
  return (
    <div aria-busy="true" className="inline-flex h-8 min-w-28 items-center">
      <span role="status" className="sr-only">
        {t('加载中…')}
      </span>
      {shown && <Skeleton className="h-7 w-28 rounded-full" />}
    </div>
  );
}

const GREETINGS: [number, string][] = [
  [5, '夜深了'],
  [11, '早上好'],
  [13, '中午好'],
  [18, '下午好'],
  [24, '晚上好'],
];

export function greetingFor(hour: number): string {
  return GREETINGS.find(([until]) => hour < until)?.[1] ?? '晚上好';
}

const STARTERS = ['做个计划', '接一个仓库', '接着最近的活'] as const;

export function homeStarters(input: { activeProjects: number; todos: number }): readonly string[] {
  return input.activeProjects === 0 && input.todos === 0
    ? STARTERS.filter((label) => label !== '接着最近的活')
    : STARTERS;
}

export function channelStream(
  stream: readonly ChiefStreamItem[],
  fallback: string,
  fresh: boolean,
): ChiefStreamItem[] {
  if (stream.some((item) => item.kind === 'user')) return [...stream];
  const opening = stream.filter((item) => item.kind !== 'error');
  if (opening.length > 0) return opening;
  const failed = opening.length < stream.length;
  return fresh || failed ? [{ kind: 'robot', markdown: fallback, seconds: '' }] : [];
}

interface HomeCProps {
  surface: ChiefSurface;
  todos: readonly TodoRecord[];
  now: number;
  projectId: string | null;
  draftProjectId?: string | null;
  projectName: string | null;
  banner?: ReactNode;
  waitNotice?: ReactNode;
  machines?: readonly MachineRow[];
  coordinatorMachineId?: string | null;
  defaultMachineId?: string | null;
  machinesQuery?: QueryLike;
  todosQuery?: QueryLike;
  tasks: TasksView;
  tasksQuery?: QueryLike;
  archived?: ArchivedProjectState | null;
  channelMissing?: boolean;
  fixtureProjects?: readonly { id: string; name: string }[];
}

export function conversationBoundaryKey(input: {
  projectId: string | null;
  chat: string | null;
  threadId: string | null;
  chiefThreadId: string | null;
}): string {
  return [
    input.projectId ?? 'coordinator',
    input.chat ?? '',
    input.threadId ?? '',
    input.chiefThreadId ?? '',
  ].join(':');
}

// The 高级 tab's row kinds (owner pick 12-11, 分组小标题): each kind ends in its own trailing part. A value row shows its
// value and the up/down chevron and opens its picker in place; a row that goes elsewhere shows its count, if any, and
// the right chevron; an action ends in nothing.
const ROW_TAIL = 'flex min-w-0 items-center gap-1 text-content-secondary tabular-nums';

function NavChevron() {
  return (
    <ChevronRight
      aria-hidden="true"
      className="size-4 flex-none text-content-faint"
      strokeWidth={1.75}
    />
  );
}

function ValueChevron() {
  return (
    <ChevronsUpDown
      aria-hidden="true"
      className="size-4 flex-none text-content-faint"
      strokeWidth={1.75}
    />
  );
}

// One group of the 高级 list: the Details tab's section label (a heading, as there) over a stack of rows.
function AdvancedGroup({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div data-testid={`advanced-group-${id}`}>
      <h3 className={DRAWER_SECTION_LABEL}>{label}</h3>
      <div className={ROW_STACK}>{children}</div>
    </div>
  );
}

function ConversationBoundary({ children, resetKey }: { children: ReactNode; resetKey: string }) {
  return (
    <SubtreeErrorBoundary resetKey={resetKey}>
      <ChiefScrollProvider>{children}</ChiefScrollProvider>
    </SubtreeErrorBoundary>
  );
}

function PanelBoundary({
  title,
  phoneTab,
  resetKey,
  onClose,
  children,
}: {
  title: string;
  phoneTab: boolean;
  resetKey: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <SubtreeErrorBoundary
      resetKey={resetKey}
      frame={(fallback) => (
        <SidePanel label={title} onDismiss={onClose} phoneTab={phoneTab} testId="panel-error">
          <SidePanelHead closeLabel={t('关闭')} onClose={onClose}>
            <SidePanelTitle>{title}</SidePanelTitle>
          </SidePanelHead>
          {fallback}
        </SidePanel>
      )}
    >
      {children}
    </SubtreeErrorBoundary>
  );
}

function DockedPanelSlideSlot({
  open,
  wide,
  maximized,
  fullWidth,
  targetWidth,
  switchKey,
  children,
}: {
  open: boolean;
  wide: boolean;
  maximized: boolean;
  fullWidth: boolean;
  targetWidth: number;
  switchKey: string;
  children: ReactNode;
}) {
  const dockedAnimatable = wide && !maximized && !fullWidth;
  const [mounted, setMounted] = useState(open);
  const [settledOpen, setSettledOpen] = useState(open);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const shownWidthRef = useRef<number | null>(null);
  const instantRef = useRef(open);
  const prevSwitchKeyRef = useRef(switchKey);
  const channelSwitchedClosed = prevSwitchKeyRef.current !== switchKey && !open;
  prevSwitchKeyRef.current = switchKey;
  const lastChildrenRef = useRef<ReactNode>(children);
  if (open && children !== null && children !== false) {
    lastChildrenRef.current = children;
  }
  if (open && !mounted && dockedAnimatable) {
    setMounted(true);
  }
  if (channelSwitchedClosed && (mounted || settledOpen)) {
    if (mounted) setMounted(false);
    if (settledOpen) setSettledOpen(false);
    shownWidthRef.current = null;
  }

  useLayoutEffect(() => {
    if (!dockedAnimatable) return;
    const el = slotRef.current;
    if (!el || el.dataset.resizing !== undefined) return;
    if (instantRef.current) {
      // A drawer that is open when the page loads appears in place: the width transition is held off for this write.
      instantRef.current = false;
      el.style.transition = 'none';
      el.style.width = `${targetWidth}px`;
      void el.offsetWidth;
      el.style.transition = '';
      shownWidthRef.current = targetWidth;
      return;
    }
    if (
      open &&
      shownWidthRef.current !== null &&
      shownWidthRef.current !== targetWidth &&
      el.style.width === `${shownWidthRef.current}px`
    ) {
      const widenFrame = requestAnimationFrame(() => {
        el.style.width = `${targetWidth}px`;
        shownWidthRef.current = targetWidth;
      });
      return () => cancelAnimationFrame(widenFrame);
    }
    if (open && el.style.width !== `${targetWidth}px`) {
      el.style.width = '0px';
      void el.offsetWidth;
    }
    const frame = requestAnimationFrame(() => {
      el.style.width = `${open ? targetWidth : 0}px`;
      shownWidthRef.current = open ? targetWidth : null;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, mounted, targetWidth, dockedAnimatable]);

  useEffect(() => {
    if (!dockedAnimatable) {
      setMounted(open);
      setSettledOpen(open);
      return;
    }
    if (open) {
      const timer = window.setTimeout(() => setSettledOpen(true), 340);
      return () => window.clearTimeout(timer);
    }
    setSettledOpen(false);
    const timer = window.setTimeout(() => setMounted(false), 350);
    return () => window.clearTimeout(timer);
  }, [open, dockedAnimatable]);

  if (!open && (!dockedAnimatable || !mounted)) return null;

  if (!dockedAnimatable) {
    return (
      <div className="contents">
        <div className="contents">{children}</div>
      </div>
    );
  }
  const content = open ? children : lastChildrenRef.current;
  return (
    <div
      ref={slotRef}
      data-slot="docked-panel-slot"
      data-panel-state={open ? 'open' : 'closing'}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      style={{ '--dock-inner-w': `${targetWidth}px` } as CSSProperties}
      className={cn(
        'relative flex h-full w-0 flex-none',
        open && settledOpen ? 'overflow-visible' : 'overflow-hidden',
      )}
    >
      <div
        data-slot="docked-panel-inner"
        className="absolute inset-y-0 left-0 flex h-full w-(--dock-inner-w) min-w-(--dock-inner-w)"
      >
        {content}
      </div>
    </div>
  );
}

export const HomeC = memo(function HomeC({
  surface,
  todos,
  now,
  projectId,
  draftProjectId,
  projectName,
  banner,
  waitNotice,
  machines = [],
  coordinatorMachineId = null,
  defaultMachineId = null,
  machinesQuery,
  todosQuery,
  tasks,
  tasksQuery,
  archived = null,
  channelMissing = false,
  fixtureProjects,
}: HomeCProps) {
  const { t } = useI18n();
  const { user, live, teamId, instanceQuery } = useLiveData();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const composeAt = composeRequest(location.state);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeScenarioFixture = resolveScenario(searchParams);
  const dockedBaseWidth = useSidePanelWidth();
  const urlArtifact = artifactTargetOf(searchParams);
  const rawThreadParam = searchParams.get(THREAD_PARAM);
  const urlThreadId =
    rawThreadParam !== null && rawThreadParam.trim() !== '' ? rawThreadParam : null;
  const rawTaskParam = searchParams.get(TASK_PARAM);
  const urlTaskId = rawTaskParam !== null && rawTaskParam.trim() !== '' ? rawTaskParam : null;
  const urlPane =
    urlArtifact === null && urlThreadId !== null ? 'tasks' : paneOf(searchParams.get(PANE_PARAM));
  const convKey = conversationPanelKey(projectId);
  const convPanel = useSyncExternalStore(
    sidePanelStore.subscribe,
    () => sidePanelStore.stateOf(convKey),
    () => sidePanelStore.stateOf(convKey),
  );
  const lastSyncRef = useRef<{ convKey: string; search: string } | null>(null);
  const panelShownStore = useSyncExternalStore(
    sidePanelStore.subscribe,
    sidePanelStore.isShown,
    () => false,
  );
  const computers = useMemo(
    () =>
      (machines ?? []).map((machine) => {
        const isChief = coordinatorMachineId !== null && machine.id === coordinatorMachineId;
        const isDefault = defaultMachineId !== null && machine.id === defaultMachineId;
        return isChief || isDefault
          ? {
              ...machine,
              ...(isChief ? { chiefHost: true } : {}),
              ...(isDefault ? { isDefault: true } : {}),
            }
          : machine;
      }),
    [machines, coordinatorMachineId, defaultMachineId],
  );
  const paneShown = true;
  const narrow = useNarrow();
  const wide = usePanelDocked();
  const [artifactFocus, setArtifactFocus] = useState<'chat' | 'panel'>('panel');
  const artifactOpened =
    typeof location.state === 'object' &&
    location.state !== null &&
    'artifactOpened' in location.state &&
    typeof location.state.artifactOpened === 'number'
      ? location.state.artifactOpened
      : 0;
  const [shownArtifactOpened, setShownArtifactOpened] = useState(artifactOpened);
  if (artifactOpened !== shownArtifactOpened) {
    setShownArtifactOpened(artifactOpened);
    if (artifactFocus !== 'panel') setArtifactFocus('panel');
  }
  const prevArtifactKeyRef = useRef<string | null>(urlArtifact?.key ?? null);
  if (urlArtifact !== null && prevArtifactKeyRef.current !== urlArtifact.key) {
    prevArtifactKeyRef.current = urlArtifact.key;
    if (artifactFocus !== 'panel') setArtifactFocus('panel');
  } else if (urlArtifact === null && prevArtifactKeyRef.current !== null) {
    prevArtifactKeyRef.current = null;
  }
  const trace = useTraceNav();
  const { patchProject, setProjectArchived } = useApiMutations(teamId);
  const projectsQuery = useProjects(teamId, live, { includeArchived: true });
  const archiveEdits = useFixtureArchiveEdits();
  const groupEdits = useFixtureGroupEdits();
  useEffect(() => scheduleWorkbenchChunkWarmup(), []);
  const mentionGroups = useMentionGroups();
  const liveSetupStep = useSetupStep();
  const rawSetupStep = archived === null ? liveSetupStep : null;
  const setupNext = rawSetupStep?.next ?? null;
  const setupModelsCoordinator = rawSetupStep?.models.coordinator ?? false;
  const setupModelsTasks = rawSetupStep?.models.tasks ?? false;
  const setupStep = useMemo<SetupStep | null>(
    () =>
      setupNext === null
        ? null
        : {
            next: setupNext,
            models: { coordinator: setupModelsCoordinator, tasks: setupModelsTasks },
          },
    [setupNext, setupModelsCoordinator, setupModelsTasks],
  );
  const modelsMissing = setupStep?.next === 'models';
  const activeProjects = splitProjectsByArchive(projectsQuery.data ?? []).active;
  const shownProjects = fixtureProjects ?? activeProjects;
  // A page opened without a pane in its URL starts with the drawer closed (the route sync below collapses a remembered
  // one), so its first frame must not draw the drawer open and slide it shut.
  const panelShown = panelShownStore && lastSyncRef.current !== null;
  const activePane: SidePanelPane | null =
    urlArtifact !== null
      ? 'artifact'
      : urlPane !== null
        ? urlPane
        : panelShown
          ? convPanel.selected
          : null;
  const sidePanelVisible = paneShown && (urlArtifact !== null || urlPane !== null || panelShown);
  const pane = sidePanelVisible ? activePane : null;
  const preSplitScrollRef = useRef<{ top: number; userScrolledWhileOpen: boolean } | null>(null);
  const prevSidePanelVisibleRef = useRef(sidePanelVisible);
  useEffect(() => {
    const wasVisible = prevSidePanelVisibleRef.current;
    prevSidePanelVisibleRef.current = sidePanelVisible;
    const viewport = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (!wasVisible && sidePanelVisible) {
      if (
        viewport !== null &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 48
      ) {
        preSplitScrollRef.current = { top: viewport.scrollTop, userScrolledWhileOpen: false };
      } else {
        preSplitScrollRef.current = null;
      }
      return;
    }
    if (wasVisible && !sidePanelVisible) {
      const saved = preSplitScrollRef.current;
      preSplitScrollRef.current = null;
      if (saved === null || saved.userScrolledWhileOpen || viewport === null) return;
      let frame1 = 0;
      let frame2 = 0;
      frame1 = requestAnimationFrame(() => {
        viewport.scrollTop = saved.top;
        frame2 = requestAnimationFrame(() => {
          viewport.scrollTop = saved.top;
        });
      });
      return () => {
        cancelAnimationFrame(frame1);
        cancelAnimationFrame(frame2);
      };
    }
    return undefined;
  }, [sidePanelVisible]);
  useEffect(() => {
    if (!sidePanelVisible || preSplitScrollRef.current === null) return;
    const viewport = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (viewport === null) return;
    const markUserScrolled = () => {
      if (preSplitScrollRef.current !== null) {
        preSplitScrollRef.current.userScrolledWhileOpen = true;
      }
    };
    viewport.addEventListener('wheel', markUserScrolled, { passive: true });
    viewport.addEventListener('pointerdown', markUserScrolled, { passive: true });
    return () => {
      viewport.removeEventListener('wheel', markUserScrolled);
      viewport.removeEventListener('pointerdown', markUserScrolled);
    };
  }, [sidePanelVisible]);
  const activeFile: FileTarget | null =
    urlArtifact ??
    (activePane === 'artifact'
      ? (convPanel.files.find((item) => item.key === convPanel.file) ??
        convPanel.files.at(-1) ??
        null)
      : null);
  const panelMaximized = !narrow && activePane !== 'tasks' && convPanel.maximized;
  const layout = resolveSidePanelLayout({
    pane: sidePanelVisible ? (activePane ?? 'launcher') : null,
    width: 420,
    wide,
    maximized: panelMaximized,
    focus: activePane === 'artifact' ? artifactFocus : 'panel',
    threadBeside: false,
  });
  const [prefill, setPrefill] = useState<{ text: string; key: number; merge?: boolean } | null>(
    null,
  );
  const openedTaskId = activePane === 'tasks' ? (urlThreadId ?? urlTaskId) : null;
  const detailsList = useDetailsListMemory(convKey, openedTaskId);
  const needsArchivedOpenedTask =
    live && openedTaskId !== null && !todos.some((item) => item.id === openedTaskId);
  const archivedOpenedQ = useArchivedTodos(teamId, needsArchivedOpenedTask);
  const archivedOpenedTodos = useMemo(
    () => (archivedOpenedQ.data ?? []).map(toDisplayTodo),
    [archivedOpenedQ.data],
  );
  const [loadingDraft, setLoadingDraft] = useState(() => ({ conversation: convKey, text: '' }));
  const loadingText = loadingDraft.conversation === convKey ? loadingDraft.text : '';
  const setLoadingText = useCallback(
    (text: string) => setLoadingDraft({ conversation: convKey, text }),
    [convKey],
  );
  const { chiefData } = surface;
  const chiefThreadId = chiefData.threadId ?? null;
  const agentBrowser = useAgentBrowser({ enabled: false, poll: false });
  const agentBrowserId = agentBrowser?.id ?? null;
  const fileKeys = useMemo(() => convPanel.files.map((item) => item.key), [convPanel.files]);
  const traceRef = useRef(trace);
  traceRef.current = trace;
  const onReleaseTrace = useCallback(() => {
    if (traceRef.current.tracing) traceRef.current.close();
  }, []);
  const lifecycleCtx = useMemo<SidePanelLifecycleContext>(
    () => ({
      teamId,
      browserId: agentBrowserId,
      fileKeys,
      onReleaseTrace,
    }),
    [teamId, agentBrowserId, fileKeys, onReleaseTrace],
  );
  const navigateToPanelState = useCallback(
    (
      next: PanelStateTarget,
      options: { replace?: boolean; state?: unknown; keepThread?: boolean } = {},
    ) => {
      const params = panelStateParams(searchParams, next, { keepThread: options.keepThread });
      setSearchParams(params, { replace: options.replace ?? true, state: options.state });
    },
    [searchParams, setSearchParams],
  );
  useEffect(() => {
    const prev = lastSyncRef.current;
    const sameRoute = prev !== null && prev.convKey === convKey && prev.search === location.search;
    lastSyncRef.current = { convKey, search: location.search };
    if (sameRoute) return;
    if (urlArtifact !== null) {
      const cur = sidePanelStore.stateOf(convKey);
      if (
        !sidePanelStore.isShown() ||
        cur.selected !== 'artifact' ||
        cur.file !== urlArtifact.key ||
        !cur.files.some((item) => item.key === urlArtifact.key)
      ) {
        sidePanelStore.openFile(convKey, urlArtifact);
      }
      return;
    }
    if (urlPane !== null) {
      const cur = sidePanelStore.stateOf(convKey);
      if (!sidePanelStore.isShown() || cur.selected !== urlPane || !cur.panes.includes(urlPane)) {
        sidePanelStore.openPane(convKey, urlPane, lifecycleCtx);
      }
      return;
    }
    if (prev === null) {
      if (sidePanelStore.isShown()) sidePanelStore.collapse();
      return;
    }
    if (prev.convKey !== convKey) {
      const synced = sidePanelStore.syncForConversation(convKey);
      if (!synced.shown) return;
      if (synced.state.selected === 'artifact') {
        const nextFile =
          synced.state.files.find((item) => item.key === synced.state.file) ??
          synced.state.files.at(-1) ??
          null;
        if (nextFile !== null) {
          navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        }
      } else if (synced.state.selected !== null) {
        navigateToPanelState({ pane: synced.state.selected, file: null }, { replace: true });
      }
      return;
    }
    const stripOverlayParams = (raw: string) => {
      const p = new URLSearchParams(raw);
      p.delete('trace');
      p.delete('run');
      p.delete('step');
      p.delete('jump');
      p.delete(MESSAGE_PARAM);
      p.delete('chief');
      return p.toString();
    };
    if (
      stripOverlayParams(prev.search) !== stripOverlayParams(location.search) &&
      sidePanelStore.isShown()
    ) {
      sidePanelStore.collapse();
    }
  }, [convKey, location.search, urlArtifact, urlPane, lifecycleCtx, navigateToPanelState]);
  const collapsePanel = useCallback(() => {
    const keepThread = activePane === 'artifact' && artifactFromOf(searchParams) !== null;
    if (activePane === 'browser' || activePane === 'machines') {
      sidePanelStore.closePane(convKey, 'browser', { lifecycle: lifecycleCtx });
    }
    sidePanelStore.collapse();
    navigateToPanelState({ pane: null, file: null, taskId: null }, { replace: true, keepThread });
  }, [activePane, convKey, lifecycleCtx, searchParams, navigateToPanelState]);
  const openSidePane = useCallback(
    (next: WorkPane, state: unknown = location.state, tab?: 'scheduled' | null) => {
      const updated = sidePanelStore.openPane(convKey, next, lifecycleCtx);
      const nextFile =
        next === 'artifact'
          ? (updated.files.find((item) => item.key === updated.file) ??
            updated.files.at(-1) ??
            null)
          : null;
      navigateToPanelState({ pane: next, file: nextFile, tab }, { replace: true, state });
    },
    [convKey, lifecycleCtx, location.state, navigateToPanelState],
  );
  const liveTodosRef = useRef(live ? todos : []);
  liveTodosRef.current = live ? todos : [];
  const openTaskView = useCallback(
    (id: string | null) => {
      const sessionId = oarSessionIdOfTodo(liveTodosRef.current.find((item) => item.id === id));
      if (id !== null && (sessionId !== null || live)) {
        prefetchWorkerSession(qc, { teamId, todoId: id, sessionId });
      }
      if (id !== null && (activePane !== 'tasks' || !sidePanelVisible)) {
        sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
      }
      navigateToPanelState({ pane: 'tasks', file: null, taskId: id }, { replace: true });
    },
    [activePane, convKey, lifecycleCtx, live, navigateToPanelState, qc, sidePanelVisible, teamId],
  );
  const selectSideFile = useCallback(
    (target: FileTarget) => {
      sidePanelStore.selectFile(convKey, target);
      setArtifactFocus('panel');
      navigateToPanelState({ pane: 'artifact', file: target }, { replace: true });
    },
    [convKey, navigateToPanelState],
  );
  const closeSideFile = useCallback(
    (key: string) => {
      const updated = sidePanelStore.closeFile(convKey, key, { lifecycle: lifecycleCtx });
      if (updated.selected === null) {
        const keepThread = activePane === 'artifact' && artifactFromOf(searchParams) !== null;
        navigateToPanelState({ pane: null, file: null }, { replace: true, keepThread });
        return;
      }
      if (updated.selected === 'artifact') {
        const nextFile =
          updated.files.find((item) => item.key === updated.file) ?? updated.files.at(-1) ?? null;
        navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        return;
      }
      navigateToPanelState({ pane: updated.selected, file: null }, { replace: true });
    },
    [activePane, convKey, lifecycleCtx, navigateToPanelState, searchParams],
  );
  const closeOtherTabs = useCallback(
    (keep: { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string }) => {
      const updated = sidePanelStore.closeOtherTabs(convKey, keep, { lifecycle: lifecycleCtx });
      if (updated.selected === 'artifact') {
        const nextFile =
          updated.files.find((item) => item.key === updated.file) ?? updated.files.at(-1) ?? null;
        navigateToPanelState({ pane: 'artifact', file: nextFile }, { replace: true });
        return;
      }
      navigateToPanelState({ pane: updated.selected, file: null }, { replace: true });
    },
    [convKey, lifecycleCtx, navigateToPanelState],
  );
  const toggleMaximized = useCallback(() => {
    sidePanelStore.setMaximized(convKey, !convPanel.maximized);
  }, [convKey, convPanel.maximized]);
  const activeChiefThreadId = live ? (chiefData.threadId ?? undefined) : undefined;
  useThreadPresence(teamId, activeChiefThreadId, activeChiefThreadId !== undefined);
  useMarkThreadRead(activeChiefThreadId);
  const conversationResetKey = conversationBoundaryKey({
    projectId,
    chat: searchParams.get('chat'),
    threadId: null,
    chiefThreadId: chiefData.threadId ?? null,
  });
  const composerRef = useRef<HTMLDivElement | null>(null);
  const setComposerNode = useCallback((node: HTMLDivElement | null) => {
    composerRef.current = node;
  }, []);
  const stageRef = useRef<HTMLElement | null>(null);
  useStageEnterTransition(stageRef, projectId ?? 'coordinator');
  const loaded = surface.load === 'ready';
  useEffect(() => {
    if (composeAt === null || !loaded) return;
    composerRef.current?.focus({ preventScroll: true });
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null },
    );
  }, [composeAt, loaded, navigate, location.pathname, location.search]);
  const scoped = useMemo(
    () => todos.filter((todo) => projectId === null || todo.projectId === projectId),
    [todos, projectId],
  );
  const channelGreeting =
    projectName === null
      ? t('{greeting}，{name}。你想让我做什么？', {
          greeting: t(greetingFor(new Date(now).getHours())),
          name: user.displayName,
        })
      : t('{name}，你想在 {project} 里做什么？', { name: user.displayName, project: projectName });
  const stream = useMemo(
    () =>
      archived !== null
        ? (chiefData.stream ?? [])
        : channelStream(chiefData.stream ?? [], channelGreeting, surface.chiefFresh),
    [chiefData.stream, archived, channelGreeting, surface.chiefFresh],
  );
  const [only, ...rest] = stream;
  const fallbackOnly =
    only !== undefined && rest.length === 0 && !(chiefData.stream ?? []).includes(only);
  const setupEmpty = modelsMissing && fallbackOnly;
  const conversation = setupEmpty ? [] : stream;
  const offlineCards = useMemo(
    () =>
      (chiefData.stream ?? []).flatMap((item) =>
        item.kind === 'runner-offline'
          ? [{ machineName: item.notice.machineName, backAt: item.notice.backAt }]
          : [],
      ),
    [chiefData.stream],
  );
  const setupCoveredByOfflineCard = offlineCardCovers(
    chiefData.outage ?? null,
    offlineCards,
    chiefData.outageMachines ?? [],
  );
  const questionScope = useMemo(
    () =>
      projectId === null
        ? null
        : new Set(
            stream.flatMap((item) =>
              item.kind === 'question' && item.status === 'pending' ? [item.requestId] : [],
            ),
          ),
    [stream, projectId],
  );
  const quickOwner = useMemo(() => {
    const full = chiefData.stream ?? [];
    const at = full.findLastIndex((item) => item.kind === 'robot');
    if (at < 0 || full.slice(at).some((item) => item.kind === 'user')) return undefined;
    return full[at];
  }, [chiefData.stream]);
  const quickReplies = setupEmpty
    ? []
    : fallbackOnly
      ? homeStarters({ activeProjects: shownProjects.length, todos: todos.length }).map((label) =>
          t(label),
        )
      : quickOwner !== undefined && stream.includes(quickOwner)
        ? chiefData.quickReplies
        : undefined;
  const scopeQuestions = (node: ReactNode) => (
    <QuestionScopeContext.Provider value={questionScope}>
      <OpenTaskContext.Provider value={openTaskView}>{node}</OpenTaskContext.Provider>
    </QuestionScopeContext.Provider>
  );
  const todoGlances = useMemo(
    () => new Map(todos.map((todo) => [todo.id, todoGlanceOf(todo)])),
    [todos],
  );
  const scopedTasks = useMemo(
    () =>
      archived !== null && projectId !== null
        ? tasksForArchivedProject(todos, projectId)
        : scopeTasks(tasks, projectId),
    [archived, projectId, todos, tasks],
  );
  const badge = needsYouBadge(scopedTasks.entries, scopedTasks.questions);
  const openQuestion = (question: QuestionTarget) => {
    const baseSearch = new URLSearchParams(location.search);
    if (!narrow && sidePanelVisible && activePane !== null && !baseSearch.has('pane')) {
      baseSearch.set('pane', activePane);
    }
    const target: QuestionTarget =
      question.projectId === null && question.threadId === chiefThreadId
        ? { ...question, threadId: null }
        : question;
    const serialized = baseSearch.toString();
    navigate(
      questionHitHref(target, serialized === '' ? '' : `?${serialized}`, { keepPane: !narrow }),
    );
  };
  const loadEarlier = surface.earlier?.onLoad;

  const jumpMessageId = searchParams.get(MESSAGE_PARAM);
  const jumpRef = useRef<{ target: string | null; threadId: string | null; pagesLoaded: number }>({
    target: null,
    threadId: null,
    pagesLoaded: 0,
  });
  if (jumpRef.current.target !== jumpMessageId || jumpRef.current.threadId !== chiefThreadId) {
    jumpRef.current = { target: jumpMessageId, threadId: chiefThreadId, pagesLoaded: 0 };
  }
  const jumpStep = messageJumpStep(jumpMessageId, {
    loaded: loaded && (!live || chiefThreadId !== null),
    stream: chiefData.stream ?? [],
    hasEarlier: chiefData.hasEarlier === true,
    loadingEarlier: surface.earlier?.loading === true,
    failedEarlier: surface.earlier?.failed === true,
    pagesLoaded: jumpRef.current.pagesLoaded,
  });
  const jumpKind = jumpStep.kind;
  const jumpFocusId = jumpStep.kind === 'focus' ? jumpStep.messageId : '';
  const clearJumpParam = useCallback(() => {
    setSearchParams(
      (prev) => {
        if (!prev.has(MESSAGE_PARAM)) return prev;
        const next = new URLSearchParams(prev);
        next.delete(MESSAGE_PARAM);
        return next;
      },
      { replace: true, state: location.state },
    );
  }, [setSearchParams, location.state]);
  const handleFocusMessage = useCallback(
    (found: boolean) => {
      if (!found) toastError(t('未能定位到这条消息'), null);
      clearJumpParam();
    },
    [clearJumpParam, t],
  );
  useEffect(() => {
    if (jumpMessageId === null || jumpMessageId === '') return;
    if (jumpKind === 'load-earlier') {
      if (jumpRef.current.pagesLoaded >= MAX_MESSAGE_JUMP_PAGES) return;
      jumpRef.current.pagesLoaded += 1;
      loadEarlier?.();
    } else if (jumpKind === 'missing') {
      toastError(t('未能定位到这条消息'), null);
      clearJumpParam();
    }
  }, [jumpMessageId, jumpKind, loadEarlier, clearJumpParam, t]);

  const tracing = trace.tracing && (chiefThreadId !== null || trace.runId !== null);
  // A task run opens the same dialog scoped to that task's ledger; a
  // Coordinator run keeps the conversation scope.
  const tracedRun = useRunTrace(trace.runId === TRACE_NONE ? null : trace.runId);
  const traceScope: TraceScope =
    tracedRun.data?.kind === 'task' && tracedRun.data.todoId !== null
      ? { kind: 'task', todoId: tracedRun.data.todoId }
      : { kind: 'coordinator', threadId: chiefThreadId };
  const openTrace = () => trace.open();
  const traceProblems = useMemo(
    () => stream.filter((item) => item.kind === 'error').length,
    [stream],
  );
  const openConversation = (target: string | null, surface: 'drawer' | 'dialog') => {
    const next = traceConversationSearch(searchParams, target, surface);
    navigate({ pathname: '/app', search: `?${next.toString()}` });
  };
  const coordinatorIcon = useCoordinatorIcon();
  const activeLiveProject =
    projectId === null
      ? null
      : ((projectsQuery.data ?? []).find((item) => item.id === projectId) ?? null);
  const activeProjectIcon = live
    ? activeLiveProject?.icon
    : projectId === null
      ? null
      : resolveScenario(searchParams).projectAvatars?.[projectId]?.icon;
  const activeIdentityName = projectName ?? t('Coordinator');
  const [isBrowserWide, setIsBrowserWide] = useState(false);
  const [customWideWidth, setCustomWideWidth] = useState<number | null>(null);
  const isSchedulesTab = searchParams.get(TASKS_TAB_PARAM) === 'scheduled';
  const [advancedExtraPage, setAdvancedExtraPage] = useState<'memory-detail' | null>(() =>
    urlMemoryDetail(searchParams) ? 'memory-detail' : null,
  );
  const [advancedNavMotion, setAdvancedNavMotion] = useState<'push' | 'pop' | null>(null);
  const [newGroupDialogOpen, setNewGroupDialogOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  useEffect(() => {
    const sync = advancedRouteSync({ searchParams, activePane });
    if (sync.kind === 'memory-detail') {
      setAdvancedExtraPage('memory-detail');
      setAdvancedNavMotion('push');
      if (sync.syncUrl) {
        openSidePane('memory');
      }
    } else if (sync.kind === 'schedules') {
      setAdvancedExtraPage(null);
      if (sync.syncUrl) {
        openSidePane('memory', location.state, 'scheduled');
      }
    }
  }, [searchParams, activePane, location.state, openSidePane]);
  const toggleBrowserWide = () => {
    setCustomWideWidth(null);
    setIsBrowserWide((prev) => !prev);
  };
  const lastDrawerPaneRef = useRef<WorkPane>('tasks');
  const lastDrawerTabRef = useRef<'scheduled' | null>(null);
  if (activePane !== null && activePane !== 'artifact') {
    lastDrawerPaneRef.current = activePane;
    lastDrawerTabRef.current = activePane === 'memory' && isSchedulesTab ? 'scheduled' : null;
  }
  const toggleRightDrawer = () => {
    if (sidePanelVisible && activePane !== 'artifact') {
      collapsePanel();
      return;
    }
    openSidePane(
      lastDrawerPaneRef.current,
      location.state,
      lastDrawerPaneRef.current === 'memory' ? lastDrawerTabRef.current : undefined,
    );
  };

  const drawerOpen = sidePanelVisible && activePane !== 'artifact';
  // Below the docked width an artifact takes the sheet in turns with the chat; on the chat's turn its Chat/Files bar is
  // the sheet's top row, so the folded sidebar's toolbar goes there and not to the title row under it.
  const artifactChatBarShown = !wide && activePane === 'artifact' && artifactFocus === 'chat';
  // The channel's glyph and name, one node for the desktop header and the phone's top row (C13). The glyph carries the
  // Coordinator's state; in the conversation a failed turn reads idle, its marker in the chat being the one notice.
  const channelIdentity = (
    <>
      <span
        aria-hidden
        data-testid="channel-glyph"
        className="grid size-3.5 flex-none place-items-center text-foreground"
      >
        {projectId === null ? (
          <CoordinatorGlyph inChat className="size-3.5 text-foreground" />
        ) : (
          <ProjectGlyph
            icon={activeProjectIcon}
            name={projectName ?? undefined}
            className="size-3.5 text-foreground"
          />
        )}
      </span>
      <h1
        data-testid="channel-identity"
        className="m-0 min-w-0 truncate text-ui leading-5 font-medium text-foreground"
      >
        {activeIdentityName}
      </h1>
    </>
  );
  // The trace button shows only while the run log has problems, the same on every screen; it carries the count for
  // screen readers.
  const traceButton = (round: boolean) =>
    traceProblems > 0 && (
      <IconTooltip
        label={t('运行记录，{n} 条异常', { n: traceProblems })}
        side="bottom"
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="trace-toggle"
            aria-label={t('运行记录')}
            aria-pressed={tracing}
            onPointerEnter={prefetchRunTraceRoute}
            onFocus={prefetchRunTraceRoute}
            onClick={() => (tracing ? trace.close() : openTrace())}
            className={round ? NARROW_ROUND_BTN : PANE_ICON_BTN}
          />
        }
      >
        {round ? (
          <ScrollText aria-hidden="true" className={NARROW_ICON_CLS} strokeWidth={1.75} />
        ) : (
          <ScrollText aria-hidden="true" {...TOOLBAR_GLYPH_FRAMED} />
        )}
        <span data-testid="trace-badge" className="sr-only">
          {traceProblems}
        </span>
      </IconTooltip>
    );
  // Rex's pane header: the thread's glyph and title on the corner line at the top left, icon buttons at the right, on
  // the sheet itself (no band, no rule under it). Below 640px the phone's top row carries the same pieces.
  const paneButtons = narrow ? null : (
    <header
      data-testid="home-c-pane-buttons"
      data-tauri-drag-region="deep"
      className="desktop-titlebar-head relative z-20 flex h-8.5 flex-none items-center gap-1.5 pr-1 pl-3"
    >
      <SheetToolbarSlot active={!layout.chatInert && !artifactChatBarShown} />
      {channelIdentity}
      <div className="ml-auto flex flex-none items-center">
        {traceButton(false)}
        <IconTooltip
          label={drawerOpen ? t('收起面板') : t('展开面板')}
          side="bottom"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="drawer-toggle"
              aria-expanded={drawerOpen}
              onClick={toggleRightDrawer}
              className={PANE_ICON_BTN}
            />
          }
        >
          <PanelRight aria-hidden="true" {...TOOLBAR_GLYPH_FRAMED} />
        </IconTooltip>
      </div>
    </header>
  );

  const hidePhoneControls =
    sidePanelVisible &&
    !layout.panelHidden &&
    (activePane === 'artifact' || activePane === 'browser');
  const phoneChrome = narrow && (
    <NarrowChrome
      identity={channelIdentity}
      trailing={traceButton(true)}
      pane={pane}
      badge={badge}
      hideControls={hidePhoneControls}
      onSection={(section) => {
        if (section !== null) resetDrawerSection(section);
      }}
    />
  );

  const memoryProject =
    projectId === null
      ? null
      : live
        ? ((projectsQuery.data ?? []).find((item) => item.id === projectId) ?? null)
        : {
            id: projectId,
            name: activeIdentityName,
          };
  const focusSwitcher =
    !wide && activePane === 'artifact' ? (
      <Suspense fallback={<DelayedArtifactSwitchFallback />}>
        <ArtifactFocusSwitch
          value={artifactFocus === 'panel' ? 'artifact' : 'chat'}
          onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
        />
      </Suspense>
    ) : narrow && activePane === 'browser' ? (
      <SegmentedTabs
        value="browser"
        label={t('对话或浏览器')}
        onChange={(next) => {
          if (next === 'chat') collapsePanel();
        }}
        options={[
          { value: 'chat', label: t('对话'), testId: 'browser-focus-chat' },
          { value: 'browser', label: t('浏览器'), testId: 'browser-focus-browser' },
        ]}
      />
    ) : null;
  const artifactChatBar = artifactChatBarShown ? (
    <div
      data-testid="artifact-chat-bar"
      data-tauri-drag-region="deep"
      className={cn(
        'desktop-titlebar-head flex flex-none items-center px-3',
        narrow ? 'h-12 border-b border-border' : RULED_TITLE_ROW,
      )}
    >
      {!narrow && <SheetToolbarSlot active={!layout.chatInert} />}
      <Suspense fallback={<DelayedArtifactSwitchFallback />}>
        <ArtifactFocusSwitch
          value="chat"
          onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
        />
      </Suspense>
    </div>
  ) : null;
  const load =
    live && teamId === undefined
      ? instanceQuery?.isError === true
        ? 'error'
        : 'loading'
      : surface.load;
  const drawerSection: DrawerSection =
    (activePane === null ? null : drawerSectionOf(activePane)) ?? 'tasks';
  const isArtifactPane = activePane === 'artifact' && activeFile !== null;
  const drawerOpenForTabs = sidePanelVisible && !isArtifactPane;
  const showAdvancedModelRow = drawerOpenForTabs && drawerSection === 'advanced';
  const modelsBlocked = modelsMissing && !setupEmpty && !setupCoveredByOfflineCard;
  const modelCatalog = useModelCatalog(showAdvancedModelRow);
  const drawerModelControl = useThreadModelControl(chiefThreadId, modelsBlocked);
  const drawerModelParts = useComposerModel(
    showAdvancedModelRow ? drawerModelControl : null,
    narrow,
    {
      row: { label: t('模型'), className: DRAWER_ROW },
    },
  );
  // The 模型 row is a value row while this conversation has a model to pick. With no model source connected it goes
  // to Settings → 模型 and says so; while the conversation and its model load, the row holds its place (A4, C34).
  const modelSourceMissing =
    modelsBlocked || (modelCatalog.ready && modelCatalog.options.length === 0);
  const modelPickable =
    drawerModelControl !== null &&
    !needsModelSource(drawerModelControl, modelCatalog.options, modelCatalog.ready);
  const modelLoadingSkeleton = useDelayedLoading(
    showAdvancedModelRow && !modelPickable && !modelSourceMissing,
  );

  const [visitedDrawerSections, setVisitedDrawerSections] = useState<DrawerSection[]>(() =>
    drawerOpenForTabs ? [drawerSection] : [],
  );
  if (drawerOpenForTabs && !visitedDrawerSections.includes(drawerSection)) {
    setVisitedDrawerSections([...visitedDrawerSections, drawerSection]);
  }
  useEffect(() => {
    if (!drawerOpenForTabs && visitedDrawerSections.length > 0) {
      setVisitedDrawerSections([]);
    }
  }, [drawerOpenForTabs, visitedDrawerSections.length]);
  const [drawerConvKey, setDrawerConvKey] = useState(convKey);
  if (drawerConvKey !== convKey) {
    setDrawerConvKey(convKey);
    setArtifactFocus('panel');
    setAdvancedNavMotion(null);
    setAdvancedExtraPage(urlMemoryDetail(searchParams) ? 'memory-detail' : null);
    setIsBrowserWide(false);
    setCustomWideWidth(null);
    setVisitedDrawerSections(drawerOpenForTabs ? [drawerSection] : []);
  }

  const resetDrawerSection = (_section: DrawerSection) => {
    setAdvancedNavMotion(null);
    setAdvancedExtraPage(null);
  };
  const selectDrawerSection = (section: DrawerSection) => {
    resetDrawerSection(section);
    const nextPane = DRAWER_SECTION_PANE[section];
    if (searchParams.has('memories') || searchParams.has('memoryId')) {
      const next = new URLSearchParams(searchParams);
      next.delete('memories');
      next.delete('memoryId');
      next.delete(TASKS_TAB_PARAM);
      next.set(PANE_PARAM, nextPane);
      setSearchParams(next, { replace: true });
      return;
    }
    openSidePane(nextPane);
  };

  const modelRow = showAdvancedModelRow ? (
    modelPickable ? (
      <div data-testid="panel-model-row" className="contents">
        {drawerModelParts.chip}
      </div>
    ) : modelSourceMissing ? (
      <Link
        to={settingsHref('routing')}
        data-slot="drawer-row"
        data-testid="panel-model-row"
        className={DRAWER_ROW}
      >
        <span>{t('模型')}</span>
        <span className={ROW_TAIL}>
          <span>{t('接入模型来源')}</span>
          <NavChevron />
        </span>
      </Link>
    ) : (
      <div
        data-testid="panel-model-row"
        aria-busy="true"
        className={cn(DRAWER_ROW, 'cursor-default')}
      >
        <span>{t('模型')}</span>
        {modelLoadingSkeleton && (
          <Skeleton data-testid="advanced-model-loading" className="h-3.5 w-24" />
        )}
      </div>
    )
  ) : null;

  const tasksBodyNode =
    drawerOpenForTabs && visitedDrawerSections.includes('tasks') ? (
      <TasksPanel
        entries={scopedTasks.entries}
        folds={detailsList.folds}
        onToggleFold={detailsList.toggleFold}
        returnedTaskId={detailsList.returnedTaskId}
        questions={scopedTasks.questions}
        projectId={projectId}
        now={now}
        onOpenQuestion={openQuestion}
        query={tasksQuery}
        onOpenThread={openTaskView}
        readOnly={archived !== null}
        active={drawerOpenForTabs && drawerSection === 'tasks'}
      />
    ) : null;

  const computerBodyNode =
    drawerOpenForTabs && visitedDrawerSections.includes('computer') ? (
      <Suspense fallback={<DelayedComputersFallback />}>
        <ComputersTab
          machines={computers}
          query={machinesQuery}
          screens={live ? undefined : activeScenarioFixture.screens}
          wide={isBrowserWide}
          onToggleWide={toggleBrowserWide}
          active={drawerOpenForTabs && drawerSection === 'computer'}
        />
      </Suspense>
    ) : null;

  const advancedSubPane: 'overview' | 'memory-detail' | 'made' | 'trace' | 'schedules' =
    activePane === 'made'
      ? 'made'
      : activePane === 'trace'
        ? 'trace'
        : advancedExtraPage === 'memory-detail'
          ? 'memory-detail'
          : isSchedulesTab
            ? 'schedules'
            : 'overview';

  const archivedProjects = useArchivedProjectIds(activeScenarioFixture);
  const madeCount = useMemo(
    () => madeListOf(scoped, archivedProjects, false).length,
    [scoped, archivedProjects],
  );
  // The 成果 count is a conclusion: none while the tasks load (a skeleton after the A4 delay) or failed to load.
  const madeCountPhase = queryPhase(
    withInstanceFailure(todosQuery, instanceQuery),
    scoped.length === 0,
  );
  const madeCountSkeleton = useDelayedLoading(madeCountPhase === 'loading');

  const memoriesQuery = useMemories(teamId, live && (drawerOpenForTabs || activePane === 'memory'));

  const scopedMemoryCount = useMemo(() => {
    const rawList = memoriesQuery.data ?? [];
    const { injected, lookup } = memoriesByLayer(rawList, projectId);
    return injected.length + lookup.length;
  }, [memoriesQuery.data, projectId]);

  const currentProjectGroup = useMemo(() => {
    if (projectId === null) return null;
    if (live) return activeLiveProject?.group ?? null;
    if (groupEdits.has(projectId)) return groupEdits.get(projectId) ?? null;
    return activeScenarioFixture.projectGroups?.[projectId] ?? null;
  }, [projectId, live, activeLiveProject?.group, groupEdits, activeScenarioFixture.projectGroups]);

  const availableGroups = useMemo(() => {
    const names = new Set<string>();
    if (live) {
      for (const proj of projectsQuery.data ?? []) {
        if (proj.archivedAt == null && proj.group != null && proj.group !== '') {
          names.add(proj.group);
        }
      }
    } else {
      for (const proj of listFixtureProjects(activeScenarioFixture, archiveEdits)) {
        if (proj.archivedAt != null) continue;
        const g = groupEdits.has(proj.id)
          ? groupEdits.get(proj.id)
          : (activeScenarioFixture.projectGroups?.[proj.id] ?? null);
        if (g != null && g !== '') names.add(g);
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [live, projectsQuery.data, activeScenarioFixture, archiveEdits, groupEdits]);

  const moveCurrentProjectToGroup = (nextGroup: string | null) => {
    if (projectId === null) return;
    if (live) {
      patchProject.mutate(
        { id: projectId, body: { group: nextGroup } },
        { onError: (error) => toastError(t('无法移动项目。'), error) },
      );
      return;
    }
    setFixtureProjectGroup(projectId, nextGroup);
  };

  const toggleArchiveCurrentProject = () => {
    if (projectId === null) return;
    const isCurrentlyArchived = archived !== null;
    if (isCurrentlyArchived) {
      if (archived?.onUnarchive !== undefined) {
        archived.onUnarchive();
      } else if (!live) {
        setFixtureProjectArchived(projectId, null);
      }
      return;
    }
    const returnParams = new URLSearchParams(location.search);
    returnParams.delete('project');
    returnParams.delete('chat');
    const returnSearch = returnParams.toString();
    if (live) {
      setProjectArchived.mutate(
        { id: projectId, archived: true },
        {
          onSuccess: () => {
            toastArchived(t, activeIdentityName, (handlers) =>
              setProjectArchived.mutate({ id: projectId, archived: false }, handlers),
            );
            navigate({
              pathname: '/app',
              search: returnSearch === '' ? '' : `?${returnSearch}`,
            });
          },
          onError: (error) => toastError(t('无法归档项目。'), error),
        },
      );
      return;
    }
    setFixtureProjectArchived(projectId, Date.now());
    toastArchived(t, activeIdentityName, () => setFixtureProjectArchived(projectId, null));
    navigate({
      pathname: '/app',
      search: returnSearch === '' ? '' : `?${returnSearch}`,
    });
  };

  const openSupervisorSettings = () => {
    const cleanParams = new URLSearchParams(location.search);
    cleanParams.delete(PANE_PARAM);
    cleanParams.delete(TASKS_TAB_PARAM);
    cleanParams.delete('memories');
    cleanParams.delete('memoryId');
    const qs = cleanParams.toString();
    if (projectId !== null) {
      cleanParams.delete('project');
      cleanParams.delete('chat');
      const projectQs = cleanParams.toString();
      navigate({
        pathname: `/app/project/${projectId}/settings`,
        search: projectQs === '' ? '' : `?${projectQs}`,
      });
      return;
    }
    navigate({
      pathname: settingsHref('routing'),
      search: qs === '' ? '' : `?${qs}`,
    });
  };

  const popToAdvancedOverview = () => {
    setAdvancedNavMotion('pop');
    setAdvancedExtraPage(null);
    if (searchParams.has('memories') || searchParams.has('memoryId')) {
      const next = new URLSearchParams(searchParams);
      next.delete('memories');
      next.delete('memoryId');
      next.delete(TASKS_TAB_PARAM);
      next.set(PANE_PARAM, 'memory');
      setSearchParams(next, { replace: true });
      return;
    }
    openSidePane('memory');
  };

  const advancedBodyNode =
    drawerOpenForTabs && visitedDrawerSections.includes('advanced') ? (
      <div className="flex flex-auto flex-col">
        {advancedSubPane !== 'overview' ? (
          <div
            key={advancedSubPane}
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              advancedNavMotion === 'push' && 'panel-subpage-push',
            )}
          >
            <div className="flex h-8 flex-none items-center gap-2 px-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="advanced-back"
                onClick={popToAdvancedOverview}
                className="gap-1 pr-3 pl-2 text-content-secondary hover:text-foreground"
              >
                <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
                <span>{t('高级')}</span>
              </Button>
              <span className="truncate text-ui font-medium text-foreground">
                {advancedSubPane === 'memory-detail'
                  ? t('记忆')
                  : advancedSubPane === 'made'
                    ? t('成果')
                    : advancedSubPane === 'schedules'
                      ? t('定时')
                      : t('运行记录')}
              </span>
            </div>
            {advancedSubPane === 'memory-detail' ? (
              <div
                data-testid="memory-side-panel"
                className="flex flex-auto flex-col px-4 pt-1 [--dialog-surface:var(--background)]"
              >
                <Suspense fallback={<DelayedThreadSkeleton />}>
                  <MemoryPanel
                    live={live}
                    teamId={teamId}
                    project={memoryProject}
                    initialMemoryId={searchParams.get('memoryId')}
                  />
                </Suspense>
              </div>
            ) : advancedSubPane === 'made' ? (
              <WorkPanel
                hosted
                todos={scoped}
                projectId={projectId}
                now={now}
                onClose={collapsePanel}
                onOpenThread={openTaskView}
                todosQuery={todosQuery}
                active={drawerOpenForTabs && drawerSection === 'advanced'}
              />
            ) : advancedSubPane === 'schedules' ? (
              <div className="px-3 py-3">
                <TasksScheduleList
                  projectId={projectId}
                  now={now}
                  candidatesQuery={tasksQuery}
                  candidates={scopedTasks.entries
                    .filter((entry) => entry.todo.archivedAt == null)
                    .map((entry) => ({
                      id: entry.todo.id,
                      title: entry.todo.title,
                      projectId: entry.todo.projectId,
                    }))}
                  active={drawerOpenForTabs && drawerSection === 'advanced'}
                  onOpenThread={openTaskView}
                />
              </div>
            ) : (
              <Suspense fallback={<DelayedThreadSkeleton />}>
                <RunTraceView
                  scope={traceScope}
                  projectId={projectId}
                  runId={trace.runId}
                  stepId={trace.stepId}
                  onSelect={trace.select}
                  onOpenConversation={(target) => openConversation(target, 'drawer')}
                  compact={!convPanel.maximized}
                />
              </Suspense>
            )}
          </div>
        ) : (
          <div
            data-testid="advanced-list"
            className={cn(
              'flex flex-col gap-3 px-2 pt-1 pb-6',
              advancedNavMotion === 'pop' && 'panel-subpage-pop',
            )}
          >
            {/* One list in three groups under the Details tab's section labels (owner pick 12-11): rows on the sheet,
              no card and no rule. */}
            <AdvancedGroup id="identity" label={projectId === null ? t('这个对话') : t('这个项目')}>
              {modelRow}
              <ProjectIconPicker
                row
                icon={projectId === null ? coordinatorIcon : activeProjectIcon}
                color={projectId === null ? null : (activeLiveProject?.color ?? null)}
                onChange={({ icon }) => {
                  if (projectId === null) {
                    setCoordinatorIcon(icon ?? null);
                  } else if (live) {
                    patchProject.mutate({ id: projectId, body: { icon } });
                  }
                }}
                triggerClassName={cn(DRAWER_ROW, 'size-auto h-(--row-h)')}
                trigger={
                  <span data-slot="drawer-row-face" className="contents">
                    <span>{t('图标')}</span>
                    <span className={ROW_TAIL}>
                      <span className="grid size-5 place-items-center">
                        {projectId === null ? (
                          <CoordinatorGlyph className="size-4" />
                        ) : (
                          <ProjectGlyph
                            icon={activeProjectIcon}
                            name={activeIdentityName}
                            className="size-4 text-content-secondary"
                          />
                        )}
                      </span>
                      <ValueChevron />
                    </span>
                  </span>
                }
              />
              {projectId !== null && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        data-slot="drawer-row"
                        data-testid="advanced-row-group"
                        className={DRAWER_ROW}
                      />
                    }
                  >
                    <span className="flex-none">{t('分组')}</span>
                    <span className={ROW_TAIL}>
                      <span className="max-w-40 truncate">
                        {currentProjectGroup ?? t('未分组')}
                      </span>
                      <ValueChevron />
                    </span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={6}
                    data-testid="advanced-group-menu"
                    className="w-48"
                  >
                    {availableGroups.map((groupName) => (
                      <DropdownMenuItem
                        key={groupName}
                        data-testid={`advanced-group-option-${groupName}`}
                        onClick={() => moveCurrentProjectToGroup(groupName)}
                        className="justify-between gap-2"
                      >
                        <span className="min-w-0 flex-1 truncate">{groupName}</span>
                        {currentProjectGroup === groupName && (
                          <Check className="size-4 flex-none text-foreground" />
                        )}
                      </DropdownMenuItem>
                    ))}
                    {currentProjectGroup !== null && (
                      <DropdownMenuItem
                        data-testid="advanced-group-remove"
                        onClick={() => moveCurrentProjectToGroup(null)}
                      >
                        {t('移出分组')}
                      </DropdownMenuItem>
                    )}
                    {(availableGroups.length > 0 || currentProjectGroup !== null) && (
                      <DropdownMenuSeparator />
                    )}
                    <DropdownMenuItem
                      data-testid="advanced-group-new"
                      onClick={() => {
                        setNewGroupName('');
                        setNewGroupDialogOpen(true);
                      }}
                    >
                      {t('新建分组')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </AdvancedGroup>

            <AdvancedGroup id="records" label={t('记录')}>
              <button
                type="button"
                data-slot="drawer-row"
                data-testid="advanced-row-memory"
                onPointerEnter={preloadMemoryPanel}
                onFocus={preloadMemoryPanel}
                onClick={() => {
                  setAdvancedNavMotion('push');
                  setAdvancedExtraPage('memory-detail');
                }}
                className={DRAWER_ROW}
              >
                <span>{t('记忆')}</span>
                <span className={ROW_TAIL}>
                  {scopedMemoryCount > 0 && <span>{scopedMemoryCount}</span>}
                  <NavChevron />
                </span>
              </button>
              <button
                type="button"
                data-slot="drawer-row"
                data-testid="advanced-row-schedules"
                onClick={() => {
                  setAdvancedNavMotion('push');
                  setAdvancedExtraPage(null);
                  openSidePane('memory', location.state, 'scheduled');
                }}
                className={DRAWER_ROW}
              >
                <span>{t('定时')}</span>
                <span className={ROW_TAIL}>
                  <NavChevron />
                </span>
              </button>
              <button
                type="button"
                data-slot="drawer-row"
                data-testid="advanced-row-made"
                aria-busy={madeCountPhase === 'loading' || undefined}
                onClick={() => {
                  setAdvancedNavMotion('push');
                  setAdvancedExtraPage(null);
                  openSidePane('made');
                }}
                className={DRAWER_ROW}
              >
                <span>{t('成果')}</span>
                <span className={ROW_TAIL}>
                  {madeCountPhase === 'loading' ? (
                    madeCountSkeleton && (
                      <Skeleton data-testid="advanced-made-loading" className="h-3.5 w-4" />
                    )
                  ) : madeCountPhase === 'error' ? null : (
                    <span>{madeCount}</span>
                  )}
                  <NavChevron />
                </span>
              </button>
              <button
                type="button"
                data-slot="drawer-row"
                data-testid="advanced-row-trace"
                onPointerEnter={prefetchRunTraceRoute}
                onFocus={prefetchRunTraceRoute}
                onClick={() => {
                  setAdvancedNavMotion('push');
                  setAdvancedExtraPage(null);
                  openSidePane('trace');
                }}
                className={DRAWER_ROW}
              >
                <span>{t('运行记录')}</span>
                <span className={ROW_TAIL}>
                  {traceProblems > 0 && (
                    // An alert, not a count: the failure ink, its icon and the medium weight.
                    <span
                      data-testid="advanced-trace-alert"
                      className="flex items-center gap-1 font-medium text-destructive"
                    >
                      <CircleAlert
                        aria-hidden="true"
                        className="size-4 flex-none"
                        strokeWidth={1.75}
                      />
                      <span>{t('{n} 条异常', { n: traceProblems })}</span>
                    </span>
                  )}
                  <NavChevron />
                </span>
              </button>
            </AdvancedGroup>

            <AdvancedGroup id="manage" label={t('管理')}>
              <button
                type="button"
                data-slot="drawer-row"
                data-testid="advanced-row-settings"
                onPointerEnter={() => {
                  if (projectId !== null)
                    prefetchProjectSettingsRoute(qc, live ? teamId : undefined);
                  else prefetchSettingsShell(qc, live ? teamId : undefined);
                }}
                onFocus={() => {
                  if (projectId !== null)
                    prefetchProjectSettingsRoute(qc, live ? teamId : undefined);
                  else prefetchSettingsShell(qc, live ? teamId : undefined);
                }}
                onClick={openSupervisorSettings}
                className={DRAWER_ROW}
              >
                <span>{projectId !== null ? t('项目设置') : t('设置')}</span>
                <span className={ROW_TAIL}>
                  <NavChevron />
                </span>
              </button>
              {projectId !== null && (
                // An action: body ink and no trailing part.
                <button
                  type="button"
                  data-slot="drawer-row"
                  data-testid="advanced-row-archive"
                  onClick={toggleArchiveCurrentProject}
                  className={DRAWER_ROW}
                >
                  <span>{archived !== null ? t('取消归档') : t('归档')}</span>
                </button>
              )}
            </AdvancedGroup>
          </div>
        )}
        {newGroupDialogOpen && projectId !== null && (
          <DialogShell
            title={t('新建分组')}
            open
            onClose={() => setNewGroupDialogOpen(false)}
            size="s"
            footer={
              <>
                <Button
                  variant="secondary"
                  className={DIALOG_BUTTON}
                  onClick={() => setNewGroupDialogOpen(false)}
                >
                  {t('取消')}
                </Button>
                <Button
                  variant="primary"
                  type="button"
                  data-testid="advanced-group-new-submit"
                  className={DIALOG_BUTTON}
                  disabled={newGroupName.trim() === ''}
                  onClick={() => {
                    const trimmed = newGroupName.trim();
                    if (trimmed === '') return;
                    moveCurrentProjectToGroup(trimmed);
                    setNewGroupDialogOpen(false);
                    toastSuccess(t('已保存'));
                  }}
                >
                  {t('保存')}
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-2">
              <label htmlFor="advanced-new-group-input" className="text-ui text-foreground">
                {t('分组名称')}
              </label>
              <Input
                id="advanced-new-group-input"
                data-testid="advanced-group-new-input"
                autoFocus
                value={newGroupName}
                onChange={(event) => setNewGroupName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    const trimmed = newGroupName.trim();
                    if (trimmed === '') return;
                    event.preventDefault();
                    moveCurrentProjectToGroup(trimmed);
                    setNewGroupDialogOpen(false);
                    toastSuccess(t('已保存'));
                  }
                }}
              />
            </div>
          </DialogShell>
        )}
      </div>
    ) : null;
  // The drawer landmark is named for what it shows: pane=memory is the 高级 tab, or the 记忆 / 定时 page inside it.
  const panelTitle =
    activePane === null
      ? t('侧边面板')
      : activePane === 'memory'
        ? advancedSubPane === 'memory-detail'
          ? t('记忆')
          : advancedSubPane === 'schedules'
            ? t('定时')
            : t('高级')
        : t(SIDE_PANEL_PANES[activePane].label);
  const browserExpandedWidth =
    typeof window !== 'undefined'
      ? Math.min(760, Math.max(540, Math.round((window.innerWidth - 264) * 0.56)))
      : 620;
  const resolvedDockSlotWidth = isArtifactPane
    ? Math.max(dockedBaseWidth, 560)
    : drawerSection === 'computer' && isBrowserWide
      ? (customWideWidth ?? browserExpandedWidth)
      : dockedBaseWidth;
  const rawWorkPanel = sidePanelVisible && (
    <PanelBoundary
      title={panelTitle}
      phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
      resetKey={`${activePane ?? 'tasks'}:${activeFile?.key ?? ''}:${projectId ?? ''}`}
      onClose={collapsePanel}
    >
      <SidePanel
        label={panelTitle}
        onDismiss={collapsePanel}
        phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
        maximized={panelMaximized}
        fullWidth={layout.fullWidth}
        hidden={layout.panelHidden}
        overrideWidth={resolvedDockSlotWidth}
        // The widened browser keeps its width for this visit only; every other drawer width is the shared, stored one.
        onResizeWidth={
          drawerSection === 'computer' && isBrowserWide ? setCustomWideWidth : undefined
        }
        testId={
          isArtifactPane ? 'artifact-panel' : activePane === 'browser' ? 'browser-pane' : undefined
        }
      >
        {isArtifactPane ? (
          <SidePanelTabBar
            files={convPanel.files}
            activePane={activePane}
            activeFileKey={activeFile?.key ?? null}
            maximized={panelMaximized}
            narrow={narrow}
            hideHead={false}
            toolbarSlot={<SheetToolbarSlot active={layout.fullWidth} />}
            focusSwitcher={layout.panelHidden ? null : focusSwitcher}
            onSelectFile={selectSideFile}
            onCloseFile={closeSideFile}
            onCloseOtherFiles={(key) => closeOtherTabs({ kind: 'file', key })}
            onToggleMaximized={toggleMaximized}
            onCollapse={collapsePanel}
          >
            <Suspense fallback={<DelayedArtifactFrame testId="artifact-loading" mode="panel" />}>
              <ArtifactBody
                target={activeFile}
                active={!layout.panelHidden}
                closePanel={collapsePanel}
              />
            </Suspense>
          </SidePanelTabBar>
        ) : (
          <OpenedTaskDrawer
            todos={todos}
            archivedTodos={archivedOpenedTodos}
            openedTaskId={openedTaskId}
            onOpenTask={openTaskView}
            onClose={collapsePanel}
            toolbarSlot={<SheetToolbarSlot active={layout.fullWidth} />}
          >
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Rex's pane header on the drawer sheet: the section tabs on the corner line at the top left (the
                  selected one is the selection capsule; no track, no underline), close at the top right. Below 640px
                  the bottom bar is this row (C13), so the panel draws none. */}
              {narrow && activePane === 'browser' && (
                <div
                  data-testid="browser-pane-mobile-head"
                  className="flex h-12 flex-none items-center gap-2 border-b border-border px-2"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="browser-pane-back"
                    className="h-11 flex-none gap-1.5 px-2.5 text-ui font-normal text-foreground"
                    onClick={collapsePanel}
                  >
                    <ArrowLeft aria-hidden className="size-4" />
                    {t('返回')}
                  </Button>
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
                    {t('Coordinator 的浏览器')}
                  </span>
                </div>
              )}
              {!narrow && (
                <DrawerHead
                  toolbarSlot={<SheetToolbarSlot active={layout.fullWidth} />}
                  onClose={collapsePanel}
                >
                  <div
                    role="tablist"
                    aria-label={t('面板分区')}
                    onKeyDown={(e) => {
                      const order = ['tasks', 'computer', 'advanced'] as const;
                      const current = order.indexOf(drawerSection);
                      if (current === -1) return;
                      let next: number | null = null;
                      if (e.key === 'ArrowRight') next = (current + 1) % order.length;
                      else if (e.key === 'ArrowLeft') {
                        next = (current - 1 + order.length) % order.length;
                      } else if (e.key === 'Home') next = 0;
                      else if (e.key === 'End') next = order.length - 1;
                      if (next === null) return;
                      const nextSection = order[next];
                      if (nextSection === undefined) return;
                      e.preventDefault();
                      selectDrawerSection(nextSection);
                      e.currentTarget
                        .querySelector<HTMLButtonElement>(
                          `[data-testid="drawer-tab-${nextSection}"]`,
                        )
                        ?.focus();
                    }}
                    className="flex min-w-0 items-center gap-0.5"
                  >
                    {(
                      [
                        { value: 'tasks', label: t('详情'), testId: 'drawer-tab-tasks' },
                        { value: 'computer', label: t('电脑'), testId: 'drawer-tab-computer' },
                        { value: 'advanced', label: t('高级'), testId: 'drawer-tab-advanced' },
                      ] as const
                    ).map((item) => {
                      const selected = drawerSection === item.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          tabIndex={selected ? 0 : -1}
                          data-testid={item.testId}
                          onPointerEnter={
                            item.value === 'computer' ? preloadComputersTab : undefined
                          }
                          onFocus={item.value === 'computer' ? preloadComputersTab : undefined}
                          onClick={() => selectDrawerSection(item.value)}
                          className={cn(
                            DRAWER_TAB,
                            selected
                              ? 'bg-(--select-fill) text-foreground shadow-(--select-edge)'
                              : 'bg-transparent text-content-secondary hover:text-foreground',
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </DrawerHead>
              )}

              <div
                data-testid="side-panel-scroll"
                ref={drawerSection === 'tasks' ? detailsList.scrollRef : undefined}
                onScroll={drawerSection === 'tasks' ? detailsList.onScroll : undefined}
                className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade pt-2 pb-8 [scrollbar-gutter:stable]"
              >
                {DRAWER_SECTION_ORDER.map((section) => {
                  if (!drawerOpenForTabs || !visitedDrawerSections.includes(section)) return null;
                  const activeSection = drawerSection === section;
                  return (
                    <div
                      key={`${convKey}:${section}`}
                      data-testid={`drawer-body-${section}`}
                      hidden={!activeSection}
                      aria-hidden={!activeSection || undefined}
                      className={activeSection ? 'flex shrink-0 grow flex-col' : 'hidden'}
                    >
                      {section === 'computer'
                        ? computerBodyNode
                        : section === 'advanced'
                          ? advancedBodyNode
                          : tasksBodyNode}
                    </div>
                  );
                })}
              </div>
            </div>
          </OpenedTaskDrawer>
        )}
      </SidePanel>
    </PanelBoundary>
  );
  const workPanel = (
    <DockedPanelSlideSlot
      open={sidePanelVisible && !layout.panelHidden}
      wide={wide}
      maximized={panelMaximized}
      fullWidth={layout.fullWidth}
      targetWidth={resolvedDockSlotWidth}
      switchKey={convKey}
    >
      {rawWorkPanel}
    </DockedPanelSlideSlot>
  );
  const openModelSetup = useCallback(
    (coordinatorOnly: boolean) => {
      if (coordinatorOnly) {
        const hashIdx = COORDINATOR_ROUTING_HREF.indexOf('#');
        const hash = hashIdx >= 0 ? COORDINATOR_ROUTING_HREF.slice(hashIdx) : '';
        navigate({ pathname: settingsHref('routing'), search: location.search, hash });
        return;
      }
      navigate({ pathname: settingsHref('routing'), search: location.search });
    },
    [navigate, location.search],
  );
  const openChiefModelSetup = useCallback(() => openModelSetup(true), [openModelSetup]);
  const notifyModelsBlocked = useCallback(() => {
    const needsPick = setupStep?.models.tasks === true;
    toastCoordinatorNotReady(
      needsPick ? t('Coordinator 还缺模型') : t('Coordinator 还不能回答'),
      needsPick
        ? t('给 Coordinator 选一个可用的模型后，它就能回复你。')
        : t('先接入模型来源，再发一次。'),
      undefined,
      {
        label: needsPick ? t('选 Coordinator 模型') : t('接入模型来源'),
        onClick: () => openModelSetup(needsPick),
      },
    );
  }, [setupStep?.models.tasks, t, openModelSetup]);
  const noopSend = useCallback(() => {}, []);
  const surfaceSend = surface.onSend;
  const onSendForProject = useCallback(
    (text: string) => surfaceSend?.(text, projectId),
    [surfaceSend, projectId],
  );
  const resolvedOnSend =
    archived !== null || modelsBlocked
      ? undefined
      : surfaceSend != null
        ? onSendForProject
        : live
          ? undefined
          : noopSend;
  const chiefConversationData = useMemo(
    () => ({
      ...chiefData,
      stream: conversation,
      ...(quickReplies !== undefined ? { quickReplies } : { quickReplies: [] }),
    }),
    [chiefData, conversation, quickReplies],
  );
  const conversationNotice = useMemo(
    () =>
      setupStep !== null && !setupCoveredByOfflineCard ? (
        <SetupPrompt step={setupStep} empty={setupEmpty} />
      ) : (
        waitNotice
      ),
    [setupStep, setupCoveredByOfflineCard, setupEmpty, waitNotice],
  );
  const { scope: chiefDraftScope, localKey: chiefDraftStorageKey } = chiefDraftKeys(
    draftProjectId ?? projectId,
  );
  const composerPlaceholder = modelsBlocked
    ? t('接入模型来源后就能发消息')
    : projectName != null
      ? t('在 {name} 里发消息', { name: projectName })
      : t('给 Coordinator 发消息');
  const archivedBar =
    archived === null ? null : (
      <div
        data-slot="home-composer"
        className="mx-auto mb-[max(var(--composer-bottom-gap),env(safe-area-inset-bottom))] w-[calc(100%-2rem)] max-w-chat"
      >
        <ArchivedProjectBar state={archived} className="w-full" />
      </div>
    );
  const handedOver = load === 'ready' && loadingText !== '';
  useEffect(() => {
    if (!handedOver) return;
    setPrefill({ text: loadingText, key: Date.now(), merge: true });
    setLoadingText('');
  }, [handedOver, loadingText, setLoadingText]);
  useEffect(() => {
    if (prefill !== null) setPrefill(null);
  }, [prefill]);
  if (channelMissing || load !== 'ready') {
    return scopeQuestions(
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <section
            ref={stageRef}
            data-testid="home-c"
            inert={layout.chatInert}
            aria-hidden={layout.chatInert || undefined}
            data-slot="sheet"
            className={`chat-interactions ${SHEET} flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
          >
            {artifactChatBar}
            {paneButtons}
            {channelMissing ? (
              <EmptyState
                testId="chief-conversation-missing"
                icon={MessageSquareWarning}
                title={t('这个对话不存在')}
                description={t('它可能已被删除或归档。你的草稿不会发到别的对话。')}
                action={{
                  label: t('回到 Coordinator'),
                  onClick: () => surface.onBackToCoordinator?.(),
                }}
                className="mt-[12vh]"
              />
            ) : load === 'loading' ? (
              <>
                <div className="min-h-0 flex-1 overflow-hidden">
                  <ConversationSkeleton />
                </div>
                {archived === null ? (
                  <LoadingComposer
                    key={convKey}
                    draft={loadingText}
                    onDraftChange={setLoadingText}
                    placeholder={composerPlaceholder}
                  />
                ) : (
                  archivedBar
                )}
              </>
            ) : (
              <EmptyState
                testId="home-c-error"
                icon={MessageSquareWarning}
                title={t('对话加载失败')}
                description={t('对话记录已保留，请重试。')}
                action={{
                  label: t('重试'),
                  onClick:
                    teamId === undefined ? () => void instanceQuery?.refetch() : surface.retry,
                }}
                className="mt-[12vh]"
              />
            )}
          </section>
          {workPanel}
        </div>
        {phoneChrome}
      </div>,
    );
  }

  return scopeQuestions(
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <section
          ref={stageRef}
          data-testid="home-c"
          inert={layout.chatInert}
          aria-hidden={layout.chatInert || undefined}
          aria-label={t('与 Coordinator 的对话')}
          data-slot="sheet"
          className={`chat-interactions ${SHEET} flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
        >
          {artifactChatBar}
          {paneButtons}
          {banner != null && (
            <div
              data-home-banner=""
              className="max-h-[40dvh] w-full flex-none overflow-y-auto px-4 pt-3 pb-1"
            >
              <div className="mx-auto w-full max-w-chat">{banner}</div>
            </div>
          )}
          {tracing && (
            <Suspense
              fallback={
                <DelayedDialogFallback title={t('运行记录')} size="page" onClose={trace.close} />
              }
            >
              <RunTraceDialog
                scope={traceScope}
                projectId={projectId}
                nav={trace}
                onOpenConversation={(target) => openConversation(target, 'dialog')}
              />
            </Suspense>
          )}
          <ConversationBoundary resetKey={conversationResetKey}>
            <ChiefConversation
              mentionGroups={mentionGroups}
              focusMessageId={jumpKind === 'focus' ? jumpFocusId : null}
              onFocusMessage={handleFocusMessage}
              chief={chiefConversationData}
              onSend={resolvedOnSend}
              onBlockedSend={archived === null && modelsBlocked ? notifyModelsBlocked : undefined}
              onRewind={archived === null ? surface.onRewind : undefined}
              onWithdraw={archived === null ? surface.onWithdraw : undefined}
              unsent={archived === null ? surface.unsent : undefined}
              onStop={archived === null ? surface.onStop : undefined}
              composerReplacement={archivedBar}
              hideComposer={setupEmpty}
              earlier={surface.earlier}
              onSettings={openChiefModelSetup}
              todoGlances={todoGlances}
              draftScope={chiefDraftScope}
              draftStorageKey={chiefDraftStorageKey}
              prefill={prefill}
              placeholder={composerPlaceholder}
              notice={conversationNotice}
              composerRef={setComposerNode}
            />
          </ConversationBoundary>
        </section>
        {workPanel}
      </div>
      {phoneChrome}
    </div>,
  );
});

function NarrowChrome({
  identity,
  trailing,
  pane,
  badge,
  hideControls,
  onSection,
}: {
  identity: ReactNode;
  trailing: ReactNode;
  pane: WorkPane | null;
  badge: number;
  hideControls: boolean;
  onSection: (section: DrawerSection | null) => void;
}) {
  const keyboardOpen = useNarrowChrome();
  if (hideControls) return null;
  return (
    <>
      <NarrowTopControls identity={identity} trailing={trailing} />
      {!keyboardOpen && <PhoneTabs pane={pane} badge={badge} onSection={onSection} />}
    </>
  );
}
