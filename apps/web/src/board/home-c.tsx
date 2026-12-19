import { cn } from 'cn';
import { ArrowLeft, ChevronLeft, MessageSquareWarning, PanelRight } from 'lucide-react';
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
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { toastCoordinatorNotReady } from '../api/coordinator-not-ready.js';
import { useArchivedTodos, useProjects } from '../api/hooks.js';
import { toDisplayTodo } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { WindowControlsReserve } from '../components/window-controls.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../coordinator/chief-conversation.js';
import { CoordinatorGlyph } from '../coordinator/chief-status-mark.js';
import { todoGlanceOf } from '../coordinator/chief-task-refs.js';
import { offlineCardCovers } from '../coordinator/coordinator-outage.js';
import { chiefDraftKeys } from '../coordinator/draft-keys.js';

const MemoryPanel = retryableLazy(
  () => import('../coordinator/memory-panel.js').then((m) => ({ default: m.MemoryPanel })),
  { warmup: false },
);

const preloadMemoryPanel = () => {
  void MemoryPanel.preload();
};

import { resolveScenario } from '@fixtures/scenario.js';
import { useStageEnterTransition } from '../components/continuity-motion.js';
import { ConversationSkeleton } from '../components/conversation-skeleton.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_FRAMED } from '../components/icon-tooltip.js';
import { DelayedArtifactFrame, DelayedThreadSkeleton } from '../components/loading-frames.js';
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
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError } from '../components/ui/toaster.js';
import { ComposerPrefillContext } from '../coordinator/composer-prefill.js';
import { QuestionScopeContext } from '../coordinator/question-pending.js';
import type { ChiefSurface } from '../coordinator/use-chief-surface.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { scheduleWorkbenchChunkWarmup } from '../lib/route-prefetch-bus.js';
import { prefetchNewestPage } from '../oar/newest-page.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import { composeColumn } from '../overlay/compose-column.js';
import { useThreadPresence } from '../pwa/thread-presence.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { settingsHref } from '../settings/settings-href.js';
import type { ChiefStreamItem, MachineRow, TodoRecord } from '../types/records.js';
import { ArchivedProjectBar, type ArchivedProjectState } from './archived-project-bar.js';

const loadArtifactPanel = () => import('./artifact/artifact-panel.js');
const ArtifactBody = retryableLazy(
  () => loadArtifactPanel().then((m) => ({ default: m.ArtifactBody })),
  {
    warmup: false,
    pick: (m) =>
      m.ArtifactBody as typeof import('./artifact/artifact-panel.js').ArtifactBody | undefined,
  },
);
const ArtifactFocusSwitch = retryableLazy(
  () => loadArtifactPanel().then((m) => ({ default: m.ArtifactFocusSwitch })),
  {
    warmup: false,
    pick: (m) =>
      m.ArtifactFocusSwitch as
        | typeof import('./artifact/artifact-panel.js').ArtifactFocusSwitch
        | undefined,
  },
);

import {
  EMPTY_KEEP_ALIVE_POOL,
  evictKeepAliveArtifact,
  isKeepAliveArtifactTarget,
  type KeepAliveArtifactPool,
  keepOnlyKeepAliveArtifact,
  upsertKeepAliveArtifact,
} from './artifact/artifact-keepalive.js';
import { artifactFromOf, artifactTargetOf, withArtifact } from './artifact/artifact-route.js';
import { returnFocusToFileLayerOpener } from './artifact/file-layer-opener.js';
import {
  InlineHtmlKeepAliveHost,
  InlineHtmlKeepAliveProvider,
} from './artifact/inline-html-keepalive.js';
import { useAgentBrowser } from './browser-pane.js';
import { DetailsLinks, type MadeCount } from './details-links.js';
import { DrawerHead } from './drawer-head.js';
import { DRAWER_TAB } from './drawer-rows.js';
import { FileCoveredLayer } from './file-covered-layer.js';
import type { FileTarget } from './file-pane.js';
import { LoadingComposer } from './loading-composer.js';
import { type PanelStateTarget, panelStateParams } from './panel-state-params.js';

const ComputersTab = retryableLazy(
  () => import('./machines-panel.js').then((m) => ({ default: m.ComputersTab })),
  { warmup: false },
);

const preloadComputersTab = () => {
  void ComputersTab.preload();
};

const tabPreload: Record<DrawerSection, (() => void) | undefined> = {
  tasks: undefined,
  computer: preloadComputersTab,
  memory: preloadMemoryPanel,
};

import {
  MAX_MESSAGE_JUMP_PAGES,
  MESSAGE_PARAM,
  messageJumpStep,
  questionHitHref,
} from './message-jump.js';
import { NarrowTopControls, useNarrowChrome } from './narrow-chrome.js';
import { composeRequest } from './open-composer.js';
import { OpenTaskContext } from './open-task-context.js';
import {
  DRAWER_SECTION_PANE,
  type DrawerSection,
  drawerSectionOf,
  PhoneTabs,
} from './phone-tabs.js';
import { splitProjectsByArchive } from './project-archive.js';
import { SetupPrompt, type SetupStep, useSetupStep } from './setup-prompt.js';
import { RULED_TITLE_ROW, SheetToolbarSlot } from './sheet-toolbar-slot.js';
import {
  SIDE_PANEL_PANES,
  type SidePanelLifecycleContext,
  type SidePanelPane,
} from './side-panel-panes.js';
import {
  conversationPanelKey,
  resolveSidePanelVisibility,
  sidePanelStore,
} from './side-panel-store.js';
import { SidePanelTabBar } from './side-panel-tab-bar.js';
import { OpenedTaskDrawer, TaskStreamView } from './task-stream-view.js';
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
  legacyPanelRedirect,
  PANE_PARAM,
  paneOf,
  TASK_PARAM,
  TASKS_TAB_PARAM,
  useMadeEntries,
  type WorkPane,
  WorkPanel,
} from './work-panel.js';

const DRAWER_SECTION_ORDER: readonly DrawerSection[] = ['tasks', 'computer', 'memory'];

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

export function DockedPanelSlideSlot({
  open,
  wide,
  maximized,
  fullWidth,
  targetWidth,
  switchKey,
  keepAlive = false,
  children,
}: {
  open: boolean;
  wide: boolean;
  maximized: boolean;
  fullWidth: boolean;
  targetWidth: number;
  switchKey: string;
  keepAlive?: boolean;
  children: ReactNode;
}) {
  const dockedAnimatable = wide && !maximized && !fullWidth;
  const [mounted, setMounted] = useState(open);
  const [settledOpen, setSettledOpen] = useState(open);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const shownWidthRef = useRef<number | null>(null);
  const prevOpenMountedRef = useRef(open);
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
    const needsFreshMountPaint = open && !prevOpenMountedRef.current && el.style.width === '';
    prevOpenMountedRef.current = mounted;
    if (needsFreshMountPaint) {
      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => {
          el.style.width = `${targetWidth}px`;
          shownWidthRef.current = targetWidth;
        });
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        if (innerFrame !== 0) cancelAnimationFrame(innerFrame);
      };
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
    const timer = window.setTimeout(() => {
      prevOpenMountedRef.current = false;
      setMounted(false);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [open, dockedAnimatable]);

  if (!open && (!dockedAnimatable || !mounted)) {
    if (!keepAlive) return null;
    return dockedAnimatable ? (
      <div data-slot="docked-panel-slot" hidden aria-hidden className="hidden">
        <div data-slot="docked-panel-inner" className="hidden">
          {children}
        </div>
      </div>
    ) : (
      <div hidden aria-hidden className="hidden">
        <div className="hidden">{children}</div>
      </div>
    );
  }

  if (!dockedAnimatable) {
    return (
      <div className="contents">
        <div className="contents">{children}</div>
      </div>
    );
  }
  const content = open || keepAlive ? children : lastChildrenRef.current;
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
  tasks,
  tasksQuery,
  archived = null,
  channelMissing = false,
  fixtureProjects,
}: HomeCProps) {
  const { t } = useI18n();
  const { user, live, teamId, instanceQuery } = useLiveData();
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
  const paneUnderFile = urlArtifact === null ? null : urlPane;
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
  const projectsQuery = useProjects(teamId, live, { includeArchived: true });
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
  const { activePane, sidePanelVisible, pane } = resolveSidePanelVisibility({
    paneShown,
    urlArtifact,
    urlPane,
    panelShown,
    convPanel,
  });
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
  const [keptByConv, setKeptByConv] = useState<{
    readonly convKey: string;
    readonly pool: KeepAliveArtifactPool;
  }>(() => ({ convKey, pool: EMPTY_KEEP_ALIVE_POOL }));
  const keptArtifacts = keptByConv.convKey === convKey ? keptByConv.pool.items : [];
  const activeArtifactKey =
    sidePanelVisible && activePane === 'artifact' ? (activeFile?.key ?? null) : null;
  const activeArtifactName =
    sidePanelVisible && activePane === 'artifact' ? (activeFile?.name ?? null) : null;
  useEffect(() => {
    if (activeArtifactKey === null || activeArtifactName === null) return;
    const candidate = { key: activeArtifactKey, name: activeArtifactName };
    if (!isKeepAliveArtifactTarget(candidate)) return;
    setKeptByConv((prev) => {
      const base = prev.convKey === convKey ? prev.pool : EMPTY_KEEP_ALIVE_POOL;
      const next = upsertKeepAliveArtifact(base, candidate);
      if (prev.convKey === convKey && next === base) return prev;
      return { convKey, pool: next };
    });
  }, [convKey, activeArtifactKey, activeArtifactName]);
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
  const prefillComposer = useCallback(
    (text: string) => setPrefill({ text, key: Date.now(), merge: true }),
    [],
  );
  const openedTaskId =
    activePane === 'tasks' || paneUnderFile === 'tasks' ? (urlThreadId ?? urlTaskId) : null;
  const detailsList = useDetailsListMemory(convKey, openedTaskId);
  const needsArchivedOpenedTask =
    live && openedTaskId !== null && !todos.some((item) => item.id === openedTaskId);
  const archivedOpenedQ = useArchivedTodos(teamId, needsArchivedOpenedTask);
  const archivedOpenedTodos = useMemo(
    () => (archivedOpenedQ.data ?? []).map(toDisplayTodo),
    [archivedOpenedQ.data],
  );
  const openedTodo =
    openedTaskId === null
      ? null
      : (todos.find((item) => item.id === openedTaskId) ??
        archivedOpenedTodos.find((item) => item.id === openedTaskId) ??
        null);
  const taskDocked = wide && activePane === 'tasks' && urlArtifact === null && openedTodo !== null;
  const taskUnderFile = paneUnderFile === 'tasks' && openedTodo !== null;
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
  const lifecycleCtx = useMemo<SidePanelLifecycleContext>(
    () => ({
      teamId,
      browserId: agentBrowserId,
      fileKeys,
    }),
    [teamId, agentBrowserId, fileKeys],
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
        } else {
          sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
          navigateToPanelState({ pane: 'tasks', file: null }, { replace: true });
        }
      } else if (synced.state.selected !== null) {
        navigateToPanelState({ pane: synced.state.selected, file: null }, { replace: true });
      } else {
        sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
        navigateToPanelState({ pane: 'tasks', file: null }, { replace: true });
      }
      return;
    }
    const stripOverlayParams = (raw: string) => {
      const p = new URLSearchParams(raw);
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
    sidePanelStore.setMaximized(convKey, false);
    sidePanelStore.collapse();
    navigateToPanelState({ pane: null, file: null, taskId: null }, { replace: true, keepThread });
  }, [activePane, convKey, lifecycleCtx, searchParams, navigateToPanelState]);
  const focusAfterFileRef = useRef(false);
  const closeFileLayer = useCallback(() => {
    focusAfterFileRef.current = true;
    if (paneUnderFile === null) {
      collapsePanel();
      return;
    }
    sidePanelStore.setMaximized(convKey, false);
    sidePanelStore.openPane(convKey, paneUnderFile, lifecycleCtx);
    setSearchParams(withArtifact(searchParams, null), { replace: true });
  }, [paneUnderFile, collapsePanel, convKey, lifecycleCtx, searchParams, setSearchParams]);
  useLayoutEffect(() => {
    if (urlArtifact !== null) return;
    if (!focusAfterFileRef.current) return;
    focusAfterFileRef.current = false;
    returnFocusToFileLayerOpener();
  }, [urlArtifact]);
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
      if (sessionId !== null) prefetchNewestPage(sessionId);
      if (id !== null && (activePane !== 'tasks' || !sidePanelVisible)) {
        sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
      }
      navigateToPanelState({ pane: 'tasks', file: null, taskId: id }, { replace: true });
    },
    [activePane, convKey, lifecycleCtx, navigateToPanelState, sidePanelVisible],
  );
  const [coordinatorOpenedTaskId, setCoordinatorOpenedTaskId] = useState<string | null>(null);
  const [composerAfterTaskClose, setComposerAfterTaskClose] = useState(false);
  const openTaskFromCoordinator = useCallback(
    (id: string) => {
      setCoordinatorOpenedTaskId(id);
      openTaskView(id);
    },
    [openTaskView],
  );
  const handleOpenTaskFromList = useCallback(
    (id: string) => {
      if (taskDocked && openedTaskId === id) {
        openTaskView(null);
        return;
      }
      openTaskView(id);
    },
    [taskDocked, openedTaskId, openTaskView],
  );
  const selectSideFile = useCallback(
    (target: FileTarget) => {
      sidePanelStore.selectFile(convKey, target);
      setArtifactFocus('panel');
      setSearchParams(withArtifact(searchParams, target), { replace: true });
    },
    [convKey, searchParams, setSearchParams],
  );
  const closeSideFile = useCallback(
    (key: string) => {
      setKeptByConv((prev) =>
        prev.convKey === convKey ? { convKey, pool: evictKeepAliveArtifact(prev.pool, key) } : prev,
      );
      const updated = sidePanelStore.closeFile(convKey, key, { lifecycle: lifecycleCtx });
      const nextFile =
        updated.selected === 'artifact'
          ? (updated.files.find((item) => item.key === updated.file) ??
            updated.files.at(-1) ??
            null)
          : null;
      if (nextFile === null) {
        closeFileLayer();
        return;
      }
      setSearchParams(withArtifact(searchParams, nextFile), { replace: true });
    },
    [convKey, lifecycleCtx, closeFileLayer, searchParams, setSearchParams],
  );
  const fullscreenOverKey = convPanel.fullscreenOver?.key ?? null;
  const urlArtifactKey = urlArtifact?.key ?? null;
  const escapeFileLayer = useCallback(() => {
    if (fullscreenOverKey !== null && fullscreenOverKey === urlArtifactKey) {
      closeSideFile(fullscreenOverKey);
      return;
    }
    closeFileLayer();
  }, [fullscreenOverKey, urlArtifactKey, closeSideFile, closeFileLayer]);
  const closeOtherTabs = useCallback(
    (keep: { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string }) => {
      setKeptByConv((prev) => {
        if (prev.convKey !== convKey) return prev;
        return {
          convKey,
          pool:
            keep.kind === 'file'
              ? keepOnlyKeepAliveArtifact(prev.pool, keep.key)
              : EMPTY_KEEP_ALIVE_POOL,
        };
      });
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
  const exitMaximized = useCallback(() => {
    sidePanelStore.setMaximized(convKey, false);
  }, [convKey]);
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
  const [detailsNavMotion, setDetailsNavMotion] = useState<'push' | 'pop' | null>(null);
  useEffect(() => {
    const next = legacyPanelRedirect(searchParams);
    if (next !== null) setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const toggleBrowserWide = () => {
    setCustomWideWidth(null);
    setIsBrowserWide((prev) => !prev);
  };
  const lastDrawerPaneRef = useRef<WorkPane>('tasks');
  const lastDrawerTabRef = useRef<'scheduled' | null>(null);
  if (activePane !== null && activePane !== 'artifact') {
    lastDrawerPaneRef.current = activePane;
    lastDrawerTabRef.current = activePane === 'tasks' && isSchedulesTab ? 'scheduled' : null;
  }
  const toggleRightDrawer = () => {
    if (sidePanelVisible && activePane !== 'artifact') {
      collapsePanel();
      return;
    }
    openSidePane(
      lastDrawerPaneRef.current,
      location.state,
      lastDrawerPaneRef.current === 'tasks' ? lastDrawerTabRef.current : undefined,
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
      <WindowControlsReserve />
    </header>
  );

  const hidePhoneControls =
    sidePanelVisible &&
    !layout.panelHidden &&
    (activePane === 'artifact' || activePane === 'browser');
  const phoneChrome = narrow && (
    <NarrowChrome
      identity={channelIdentity}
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
      <WindowControlsReserve />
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
  const modelsBlocked = modelsMissing && !setupEmpty && !setupCoveredByOfflineCard;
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
    setDetailsNavMotion(null);
    setIsBrowserWide(false);
    setCustomWideWidth(null);
    setVisitedDrawerSections(drawerOpenForTabs ? [drawerSection] : []);
  }

  const resetDrawerSection = (_section: DrawerSection) => {
    setDetailsNavMotion(null);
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

  const detailsSubPane: 'overview' | 'made' | 'schedules' =
    activePane === 'made'
      ? 'made'
      : activePane === 'tasks' && isSchedulesTab
        ? 'schedules'
        : 'overview';

  const made = useMadeEntries(projectId, false, drawerOpenForTabs);
  const madeCount = made.entries.length;
  const madeCountPhase = queryPhase(
    withInstanceFailure(made.query, instanceQuery),
    madeCount === 0,
  );
  const madeCountSkeleton = useDelayedLoading(madeCountPhase === 'loading');
  const madeCountShown: MadeCount =
    madeCountPhase === 'loading'
      ? { phase: 'loading', skeleton: madeCountSkeleton }
      : madeCountPhase === 'error'
        ? { phase: 'error' }
        : { phase: 'ready', count: madeCount };

  const openDetailsSubPage = (target: 'made' | 'schedules') => {
    setDetailsNavMotion('push');
    if (target === 'made') openSidePane('made');
    else openSidePane('tasks', location.state, 'scheduled');
  };
  const popToDetailsOverview = () => {
    setDetailsNavMotion('pop');
    openSidePane('tasks');
  };

  const detailsInSection = drawerOpenForTabs && drawerSection === 'tasks';
  const tasksBodyNode =
    drawerOpenForTabs && visitedDrawerSections.includes('tasks') ? (
      <div className="flex flex-auto flex-col">
        {detailsSubPane !== 'overview' ? (
          <div
            key={detailsSubPane}
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              detailsNavMotion === 'push' && 'panel-subpage-push',
            )}
          >
            <div className="flex h-8 flex-none items-center gap-2 px-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="details-back"
                onClick={popToDetailsOverview}
                className="gap-1 pr-3 pl-2 text-content-secondary hover:text-foreground"
              >
                <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
                <span>{t('详情')}</span>
              </Button>
              <span className="truncate text-ui font-medium text-foreground">
                {detailsSubPane === 'made' ? t('成果') : t('定时')}
              </span>
            </div>
            {detailsSubPane === 'made' ? (
              <WorkPanel
                hosted
                projectId={projectId}
                now={now}
                onClose={collapsePanel}
                active={detailsInSection}
              />
            ) : (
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
                  active={detailsInSection}
                  onOpenThread={openTaskView}
                />
              </div>
            )}
          </div>
        ) : (
          <div
            className={cn(
              'flex flex-auto flex-col',
              detailsNavMotion === 'pop' && 'panel-subpage-pop',
            )}
          >
            <TasksPanel
              entries={scopedTasks.entries}
              folds={detailsList.folds}
              onToggleFold={detailsList.toggleFold}
              openThreadId={taskDocked ? openedTaskId : null}
              dockedTask={wide}
              focusRowOnClose={!composerAfterTaskClose}
              returnedTaskId={detailsList.returnedTaskId}
              questions={scopedTasks.questions}
              projectId={projectId}
              now={now}
              onOpenQuestion={openQuestion}
              query={tasksQuery}
              onOpenThread={handleOpenTaskFromList}
              readOnly={archived !== null}
              active={detailsInSection}
            />
            <DetailsLinks
              made={madeCountShown}
              onOpenMade={() => openDetailsSubPage('made')}
              onOpenSchedules={() => openDetailsSubPage('schedules')}
            />
          </div>
        )}
      </div>
    ) : null;

  const memoryBodyNode =
    drawerOpenForTabs && visitedDrawerSections.includes('memory') ? (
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
    ) : null;
  const panelTitle =
    activePane === null
      ? t('侧边面板')
      : activePane === 'tasks' && detailsSubPane === 'schedules'
        ? t('定时')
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
  const hasArtifactKeepAlive = keptArtifacts.length > 0;
  const isArtifactOpen = sidePanelVisible && isArtifactPane;
  const keepWorkPanelMounted = sidePanelVisible || hasArtifactKeepAlive;
  const rawWorkPanel = keepWorkPanelMounted && (
    <PanelBoundary
      title={panelTitle}
      phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
      resetKey={`${activePane ?? 'tasks'}:${activeFile?.key ?? ''}:${projectId ?? ''}`}
      onClose={collapsePanel}
    >
      <SidePanel
        label={panelTitle}
        onDismiss={isArtifactOpen ? closeFileLayer : collapsePanel}
        phoneTab={activePane !== null && SIDE_PANEL_PANES[activePane].phoneTab}
        maximized={panelMaximized}
        fullWidth={layout.fullWidth}
        hidden={!sidePanelVisible || layout.panelHidden}
        overrideWidth={resolvedDockSlotWidth}
        // The widened browser keeps its width for this visit only; every other drawer width is the shared, stored one.
        onResizeWidth={
          drawerSection === 'computer' && isBrowserWide ? setCustomWideWidth : undefined
        }
        testId={
          isArtifactOpen
            ? 'artifact-panel'
            : sidePanelVisible && activePane === 'browser'
              ? 'browser-pane'
              : undefined
        }
      >
        {(isArtifactPane || hasArtifactKeepAlive) && (
          <div
            hidden={!isArtifactOpen}
            aria-hidden={!isArtifactOpen || undefined}
            className={isArtifactOpen ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          >
            <SidePanelTabBar
              files={convPanel.files}
              activePane={activePane}
              activeFileKey={activeFile?.key ?? null}
              maximized={panelMaximized}
              narrow={narrow}
              hideHead={!isArtifactOpen}
              toolbarSlot={<SheetToolbarSlot active={layout.fullWidth} />}
              focusSwitcher={layout.panelHidden || !isArtifactOpen ? null : focusSwitcher}
              onSelectFile={selectSideFile}
              onCloseFile={closeSideFile}
              onCloseOtherFiles={(key) => closeOtherTabs({ kind: 'file', key })}
              onToggleMaximized={toggleMaximized}
              onCollapse={closeFileLayer}
            >
              <ComposerPrefillContext.Provider value={prefillComposer}>
                <Suspense
                  fallback={<DelayedArtifactFrame testId="artifact-loading" mode="panel" />}
                >
                  <ArtifactBody
                    target={activeFile}
                    keptTargets={keptArtifacts}
                    active={isArtifactOpen && !layout.panelHidden}
                    maximized={panelMaximized}
                    onExitMaximized={
                      fullscreenOverKey !== null && fullscreenOverKey === urlArtifactKey
                        ? undefined
                        : exitMaximized
                    }
                    closePanel={escapeFileLayer}
                  />
                </Suspense>
              </ComposerPrefillContext.Provider>
            </SidePanelTabBar>
          </div>
        )}
        {sidePanelVisible && (!isArtifactPane || (!wide && taskUnderFile)) && (
          <FileCoveredLayer covered={isArtifactPane}>
            <OpenedTaskDrawer
              covered={isArtifactPane}
              todos={todos}
              archivedTodos={archivedOpenedTodos}
              openedTaskId={taskDocked ? null : openedTaskId}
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
                        const order = ['tasks', 'computer', 'memory'] as const;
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
                          { value: 'memory', label: t('记忆'), testId: 'drawer-tab-memory' },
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
                            onPointerEnter={tabPreload[item.value]}
                            onFocus={tabPreload[item.value]}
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
                          : section === 'memory'
                            ? memoryBodyNode
                            : tasksBodyNode}
                      </div>
                    );
                  })}
                </div>
              </div>
            </OpenedTaskDrawer>
          </FileCoveredLayer>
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
      keepAlive={hasArtifactKeepAlive}
    >
      {rawWorkPanel}
    </DockedPanelSlideSlot>
  );
  const [taskFloating, setTaskFloating] = useState(false);
  const closeDockedTask = useCallback(() => {
    if (openedTaskId !== null && openedTaskId === coordinatorOpenedTaskId)
      setComposerAfterTaskClose(true);
    setCoordinatorOpenedTaskId(null);
    openTaskView(null);
  }, [coordinatorOpenedTaskId, openedTaskId, openTaskView]);
  useEffect(() => {
    if (!composerAfterTaskClose || openedTodo !== null || taskFloating) return;
    setComposerAfterTaskClose(false);
    composerRef.current?.focus({ preventScroll: true });
  }, [composerAfterTaskClose, openedTodo, taskFloating]);
  const dockedTaskPanel =
    (taskDocked || (wide && taskUnderFile)) && openedTodo !== null ? (
      <SubtreeErrorBoundary resetKey={openedTodo.id}>
        <SidePanel
          docked
          covered={!taskDocked}
          besideRestingWidth={resolvedDockSlotWidth}
          label={openedTodo.title}
          onDismiss={closeDockedTask}
          testId="docked-task-panel"
          scrimTestId="docked-task-scrim"
          onFloatingChange={setTaskFloating}
        >
          <TaskStreamView
            key={openedTodo.id}
            todo={openedTodo}
            covered={!taskDocked}
            docked
            onBack={closeDockedTask}
            onClose={collapsePanel}
            toolbarSlot={null}
          />
        </SidePanel>
      </SubtreeErrorBoundary>
    ) : null;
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
  const bodyContent = channelMissing ? (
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
  ) : load !== 'ready' ? (
    <EmptyState
      testId="home-c-error"
      icon={MessageSquareWarning}
      title={t('对话加载失败')}
      description={t('对话记录已保留，请重试。')}
      action={{
        label: t('重试'),
        onClick: teamId === undefined ? () => void instanceQuery?.refetch() : surface.retry,
      }}
      className="mt-[12vh]"
    />
  ) : (
    <>
      {banner != null && (
        <div
          data-home-banner=""
          className="max-h-[40dvh] w-full flex-none overflow-y-auto px-4 pt-3 pb-1"
        >
          <div className="mx-auto w-full max-w-chat">{banner}</div>
        </div>
      )}
      <OpenTaskContext.Provider value={openTaskFromCoordinator}>
        <ConversationBoundary resetKey={conversationResetKey}>
          <ChiefConversation
            mentionGroups={mentionGroups}
            focusMessageId={jumpKind === 'focus' ? jumpFocusId : null}
            onFocusMessage={handleFocusMessage}
            chief={chiefConversationData}
            onSend={resolvedOnSend}
            onBlockedSend={archived === null && modelsBlocked ? notifyModelsBlocked : undefined}
            onRetryTurn={archived === null ? surface.onRetryTurn : undefined}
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
      </OpenTaskContext.Provider>
    </>
  );

  return scopeQuestions(
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <InlineHtmlKeepAliveProvider>
          <section
            ref={stageRef}
            {...(channelMissing || load !== 'ready' ? {} : composeColumn)}
            data-testid="home-c"
            inert={layout.chatInert || taskFloating}
            aria-hidden={layout.chatInert || taskFloating || undefined}
            aria-label={channelMissing || load !== 'ready' ? undefined : t('与 Coordinator 的对话')}
            data-slot="sheet"
            className={`chat-interactions ${SHEET} flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
          >
            {artifactChatBar}
            {paneButtons}
            {bodyContent}
            <InlineHtmlKeepAliveHost />
          </section>
        </InlineHtmlKeepAliveProvider>
        {dockedTaskPanel}
        {workPanel}
      </div>
      {phoneChrome}
    </div>,
  );
});

function NarrowChrome({
  identity,
  pane,
  badge,
  hideControls,
  onSection,
}: {
  identity: ReactNode;
  pane: WorkPane | null;
  badge: number;
  hideControls: boolean;
  onSection: (section: DrawerSection | null) => void;
}) {
  const keyboardOpen = useNarrowChrome();
  if (hideControls) return null;
  return (
    <>
      <NarrowTopControls identity={identity} />
      {!keyboardOpen && <PhoneTabs pane={pane} badge={badge} onSection={onSection} />}
    </>
  );
}
