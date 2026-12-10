import { cn } from 'cn';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  MessageSquareWarning,
  Pencil,
  Plus,
  ScrollText,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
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
import { useApiMutations, useMemories, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import {
  ChiefConversation,
  ChiefScrollProvider,
  useMentionGroups,
} from '../chief/chief-conversation.js';
import {
  ChiefStatusMark,
  CoordinatorGlyph,
  setCoordinatorIcon,
  useCoordinatorIcon,
} from '../chief/chief-status-mark.js';
import { todoGlanceOf } from '../chief/chief-task-refs.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import { offlineCardCovers } from '../chief/coordinator-outage.js';
import { chiefDraftKeys } from '../chief/draft-keys.js';
import { memoriesByLayer } from '../chief/memory-list.js';
import { MemoryPanel } from '../chief/memory-panel.js';
import { needsModelSource } from '../chief/model-pane-data.js';
import { QuestionScopeContext } from '../chief/question-pending.js';
import type { ChiefSurface } from '../chief/use-chief-surface.js';
import { useStageEnterTransition } from '../components/continuity-motion.js';
import { ConversationSkeleton } from '../components/conversation-skeleton.js';
import { EmptyState } from '../components/empty-state.js';
import {
  CHROME_ROUND_BTN_CLS,
  CHROME_ROUND_ICON_CLS,
  IconTooltip,
} from '../components/icon-tooltip.js';
import { ListCard } from '../components/list-card.js';
import { DelayedDialogFallback, DelayedThreadSkeleton } from '../components/loading-frames.js';
import type { QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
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
import {
  DIALOG_PRIMARY_BUTTON,
  DIALOG_TEXT_BUTTON,
  DialogShell,
} from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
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
import { useI18n } from '../i18n/provider.js';
import {
  prefetchProjectSettingsRoute,
  prefetchRunTraceRoute,
  prefetchSettingsShell,
  scheduleWorkbenchChunkWarmup,
} from '../lib/route-prefetch.js';
import { useThreadPresence } from '../pwa/thread-presence.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import type { TraceScope } from '../runs/run-items.js';
import { useRunTrace } from '../runs/run-trace-api.js';
import { TRACE_NONE, useTraceNav } from '../runs/trace-nav.js';
import { settingsHref } from '../settings/settings-href.js';
import { toastArchived } from './archive-toast.js';
import {
  ARCHIVED_PROJECT_WRITE_REASON,
  ArchivedProjectBar,
  type ArchivedProjectState,
} from './archived-project-bar.js';
import { ArtifactBody, ArtifactFocusSwitch } from './artifact/artifact-panel.js';
import {
  ARTIFACT_FROM_PARAM,
  artifactFromOf,
  artifactTargetOf,
  withArtifact,
} from './artifact/artifact-route.js';
import {
  BrowserGlobeButton,
  InlineBrowserSection,
  useAgentBrowser,
  useBrowserDot,
} from './browser-pane.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM, type FileTarget } from './file-pane.js';
import { LoadingComposer } from './loading-composer.js';
import { MachineChip, MachinesPanel } from './machines-panel.js';
import {
  MAX_MESSAGE_JUMP_PAGES,
  MESSAGE_PARAM,
  messageJumpStep,
  questionHitHref,
} from './message-jump.js';
import { mobileNewProjectHref, shouldShowMobileEmptyNewProject } from './mobile-shell-model.js';
import { NarrowTopControls, useNarrowChrome } from './narrow-chrome.js';
import { composeRequest } from './open-composer.js';
import { OpenTaskContext } from './open-task-context.js';
import { PhoneTabs } from './phone-tabs.js';
import { splitProjectsByArchive } from './project-archive.js';
import { ProjectIconPicker } from './project-icon-picker.js';
import { SetupPrompt, useSetupStep } from './setup-prompt.js';
import {
  SIDE_PANEL_PANES,
  type SidePanelLifecycleContext,
  type SidePanelPane,
} from './side-panel-panes.js';
import { conversationPanelKey, sidePanelStore } from './side-panel-store.js';
import { SidePanelTabBar } from './side-panel-tab-bar.js';
import { channelIdentityLabel, useSidebarRailed } from './sidebar-state.js';
import { TasksPaneBody } from './task-stream-view.js';
import { resolveTargetProjectId } from './tasks-add-model.js';
import { TasksScheduleList } from './tasks-schedule-list.js';
import {
  needsYouBadge,
  type QuestionTarget,
  scopeTasks,
  type TasksView,
} from './tasks-sections.js';
import { useMarkThreadRead } from './use-mark-thread-read.js';
import { useNarrow, usePanelDocked } from './use-narrow.js';
import {
  PANE_PARAM,
  paneOf,
  TASK_PARAM,
  TASKS_TAB_PARAM,
  type WorkPane,
  WorkPanel,
} from './work-panel.js';

const RunTraceDialog = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceDialog })),
);
const RunTraceView = retryableLazy(() =>
  import('../runs/run-trace.js').then((m) => ({ default: m.RunTraceView })),
);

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
  recoverGreeting = false,
): ChiefStreamItem[] {
  if (recoverGreeting || stream.some((item) => item.kind === 'user')) return [...stream];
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
  children,
}: {
  open: boolean;
  wide: boolean;
  maximized: boolean;
  fullWidth: boolean;
  targetWidth: number;
  children: ReactNode;
}) {
  const dockedAnimatable = wide && !maximized && !fullWidth;
  const [mounted, setMounted] = useState(open);
  const [settledOpen, setSettledOpen] = useState(open);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const shownWidthRef = useRef<number | null>(null);
  const instantRef = useRef(open);
  const lastChildrenRef = useRef<ReactNode>(children);
  if (open && children !== null && children !== false) {
    lastChildrenRef.current = children;
  }
  if (open && !mounted && dockedAnimatable) {
    setMounted(true);
  }

  useLayoutEffect(() => {
    if (!dockedAnimatable) return;
    const el = slotRef.current;
    if (!el || el.dataset.resizing !== undefined) return;
    if (instantRef.current) {
      instantRef.current = false;
      el.style.width = `${targetWidth}px`;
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

  if (!dockedAnimatable) {
    return open ? children : null;
  }
  if (!mounted && !open) return null;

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

export function HomeC({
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
  const { user, live, teamId, teamsQuery } = useLiveData();
  const navigate = useNavigate();
  const location = useLocation();
  const composeAt = composeRequest(location.state);
  const [searchParams, setSearchParams] = useSearchParams();
  const dockedBaseWidth = useSidePanelWidth();
  const urlPane = paneOf(searchParams.get(PANE_PARAM));
  const urlArtifact = artifactTargetOf(searchParams);
  const convKey = conversationPanelKey(projectId);
  const convPanel = useSyncExternalStore(
    sidePanelStore.subscribe,
    () => sidePanelStore.stateOf(convKey),
    () => sidePanelStore.stateOf(convKey),
  );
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
  const { createTodo, patchProject, setProjectArchived } = useApiMutations(teamId);
  const projectsQuery = useProjects(teamId, live, { includeArchived: true });
  const memoriesQuery = useMemories(teamId, live);
  const archiveEdits = useFixtureArchiveEdits();
  const groupEdits = useFixtureGroupEdits();
  useEffect(() => scheduleWorkbenchChunkWarmup(), []);
  const mentionGroups = useMentionGroups();
  const liveSetupStep = useSetupStep();
  const setupStep = archived === null ? liveSetupStep : null;
  const modelsMissing = setupStep?.next === 'models';
  const activeProjects = splitProjectsByArchive(projectsQuery.data ?? []).active;
  const shownProjects = fixtureProjects ?? activeProjects;
  const saveProjectId =
    projectId ?? (activeProjects.length === 1 ? (activeProjects[0]?.id ?? null) : null);
  const activePane: SidePanelPane | null =
    urlArtifact !== null
      ? 'artifact'
      : urlPane !== null
        ? urlPane
        : panelShownStore
          ? convPanel.selected
          : null;
  const sidePanelVisible =
    paneShown && (urlArtifact !== null || urlPane !== null || panelShownStore);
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
  const openedTaskId = activePane === 'tasks' ? searchParams.get(TASK_PARAM) : null;
  const [loadingDraft, setLoadingDraft] = useState('');
  const { chiefData } = surface;
  const chiefThreadId = chiefData.threadId ?? null;
  const agentBrowser = useAgentBrowser();
  const lifecycleCtx = useMemo<SidePanelLifecycleContext>(
    () => ({
      teamId,
      browserId: agentBrowser?.id ?? null,
      fileKeys: convPanel.files.map((item) => item.key),
      onReleaseTrace: () => {
        if (trace.tracing) trace.close();
      },
    }),
    [teamId, agentBrowser?.id, convPanel.files, trace],
  );
  const navigateToPanelState = useCallback(
    (
      next: { pane: SidePanelPane | null; file: FileTarget | null; taskId?: string | null },
      options: { replace?: boolean; state?: unknown; keepThread?: boolean } = {},
    ) => {
      const params = new URLSearchParams(searchParams);
      params.delete(TASKS_TAB_PARAM);
      params.delete(ARTIFACT_PARAM);
      params.delete(ARTIFACT_NAME_PARAM);
      params.delete(ARTIFACT_FROM_PARAM);
      params.delete(PANE_PARAM);
      if (next.pane !== 'tasks') {
        params.delete(TASK_PARAM);
      } else if (next.taskId !== undefined) {
        if (next.taskId === null) params.delete(TASK_PARAM);
        else params.set(TASK_PARAM, next.taskId);
      }
      if (next.pane === 'artifact' && next.file !== null) {
        const withFile = withArtifact(params, next.file);
        setSearchParams(withFile, { replace: options.replace ?? true, state: options.state });
        return;
      }
      if (next.pane !== null && next.pane !== 'artifact') {
        params.set(PANE_PARAM, next.pane);
      }
      setSearchParams(params, { replace: options.replace ?? true, state: options.state });
    },
    [searchParams, setSearchParams],
  );
  const lastSyncRef = useRef<{ convKey: string; search: string } | null>(null);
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
    if (activePane === 'browser') {
      sidePanelStore.closePane(convKey, 'browser', { lifecycle: lifecycleCtx });
    }
    sidePanelStore.collapse();
    navigateToPanelState({ pane: null, file: null, taskId: null }, { replace: true, keepThread });
  }, [activePane, convKey, lifecycleCtx, searchParams, navigateToPanelState]);
  const openSidePane = useCallback(
    (next: WorkPane, state: unknown = location.state) => {
      const updated = sidePanelStore.openPane(convKey, next, lifecycleCtx);
      const nextFile =
        next === 'artifact'
          ? (updated.files.find((item) => item.key === updated.file) ??
            updated.files.at(-1) ??
            null)
          : null;
      navigateToPanelState({ pane: next, file: nextFile }, { replace: true, state });
    },
    [convKey, lifecycleCtx, location.state, navigateToPanelState],
  );
  const showPane = useCallback(
    (next: WorkPane | null, state: unknown = location.state) => {
      if (next === null) collapsePanel();
      else openSidePane(next, state);
    },
    [collapsePanel, openSidePane, location.state],
  );
  const togglePane = (next: WorkPane) => {
    showPane(activePane === next && sidePanelVisible && paneShown ? null : next);
  };
  const openTaskView = useCallback(
    (id: string | null) => {
      if (id !== null && (activePane !== 'tasks' || !sidePanelVisible)) {
        sidePanelStore.openPane(convKey, 'tasks', lifecycleCtx);
      }
      navigateToPanelState({ pane: 'tasks', file: null, taskId: id }, { replace: true });
    },
    [activePane, convKey, lifecycleCtx, navigateToPanelState, sidePanelVisible],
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
        navigateToPanelState({ pane: null, file: null }, { replace: true });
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
    [convKey, lifecycleCtx, navigateToPanelState],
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
  const channelKey = conversationBoundaryKey({
    projectId,
    chat: null,
    threadId: null,
    chiefThreadId: chiefData.threadId ?? null,
  });
  const composerRef = useRef<HTMLDivElement | null>(null);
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
        : channelStream(
            chiefData.stream ?? [],
            channelGreeting,
            surface.chiefFresh,
            surface.onRetryGreeting !== undefined,
          ),
    [chiefData.stream, archived, channelGreeting, surface.chiefFresh, surface.onRetryGreeting],
  );
  const browserDot = useBrowserDot(stream, agentBrowser, pane === 'browser');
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
  const scopedTasks = useMemo(() => scopeTasks(tasks, projectId), [tasks, projectId]);
  const badge = needsYouBadge(scopedTasks.entries, scopedTasks.questions);
  const openQuestion = (question: QuestionTarget) => {
    navigate(questionHitHref(question, location.search, { keepPane: !narrow }));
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
    const next = new URLSearchParams(searchParams);
    next.delete(MESSAGE_PARAM);
    setSearchParams(next, { replace: true, state: location.state });
  }, [searchParams, setSearchParams, location.state]);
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
  const openConversation = (target: string | null) => {
    const next = new URLSearchParams();
    const scenario = searchParams.get('scenario');
    if (scenario !== null) next.set('scenario', scenario);
    if (target !== null) {
      next.set('project', target);
      next.set('chat', '1');
    }
    next.set('trace', '1');
    navigate({ pathname: '/app', search: `?${next.toString()}` });
  };
  const heading = <h1 className="sr-only">{projectName ?? t('Coordinator')}</h1>;
  const sidebarRailed = useSidebarRailed();
  const desktopChannelIdentity = channelIdentityLabel({
    narrow: false,
    sidebarRailed,
    projectName,
    coordinatorLabel: t('Coordinator'),
  });
  const browserOpen = pane === 'browser' && paneShown;
  const browserGlobe = (round: boolean) =>
    agentBrowser !== null && (
      <BrowserGlobeButton
        round={round}
        open={browserOpen}
        dot={browserDot}
        onToggle={() => togglePane('browser')}
      />
    );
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
  const [renamingHero, setRenamingHero] = useState<string | null>(null);
  const renamingProjectRef = useRef<{ id: string; originalName: string } | null>(null);
  const [isBrowserWide, setIsBrowserWide] = useState(false);
  const [customRestWidth, setCustomRestWidth] = useState<number>(360);
  const [customWideWidth, setCustomWideWidth] = useState<number | null>(null);
  const [advancedExtraPage, setAdvancedExtraPage] = useState<'schedules' | 'memory-detail' | null>(
    () =>
      searchParams.get('memories') === '1' || searchParams.get('memoryId') !== null
        ? 'memory-detail'
        : searchParams.get('tab') === 'scheduled'
          ? 'schedules'
          : null,
  );
  const [advancedNavMotion, setAdvancedNavMotion] = useState<'push' | 'pop' | null>(null);
  const [newGroupDialogOpen, setNewGroupDialogOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  useEffect(() => {
    if (searchParams.get('memories') === '1' || searchParams.get('memoryId') !== null) {
      setAdvancedExtraPage('memory-detail');
      setAdvancedNavMotion('push');
      if (activePane !== 'memory') {
        openSidePane('memory');
      }
    } else if (searchParams.get('tab') === 'scheduled') {
      setAdvancedExtraPage('schedules');
      if (activePane !== 'memory') {
        openSidePane('memory');
      }
    }
  }, [searchParams, activePane, openSidePane]);
  const toggleBrowserWide = () => {
    setCustomWideWidth(null);
    setIsBrowserWide((prev) => !prev);
  };
  const lastDrawerPaneRef = useRef<WorkPane>('tasks');
  if (activePane !== null && activePane !== 'artifact') {
    lastDrawerPaneRef.current = activePane;
  }
  const toggleRightDrawer = () => {
    if (sidePanelVisible && activePane !== 'artifact') {
      collapsePanel();
      return;
    }
    openSidePane(lastDrawerPaneRef.current);
  };

  const paneButtons = narrow ? (
    heading
  ) : (
    <header
      data-testid="home-c-pane-buttons"
      className="chat-top-fade relative z-20 flex h-15 flex-none items-center justify-center px-5 pt-2.5 pb-2.5 in-data-[chat-top=under-header]:pointer-events-none in-data-[chat-top=under-header]:-mb-15 in-data-[chat-top=under-header]:*:pointer-events-auto"
    >
      {heading}
      <button
        type="button"
        data-testid="chat-head-pill"
        aria-expanded={sidePanelVisible && activePane !== 'artifact'}
        aria-label={sidePanelVisible && activePane !== 'artifact' ? t('收起面板') : t('展开面板')}
        onClick={toggleRightDrawer}
        className="chat-head-pill relative isolate mx-auto flex h-10 min-w-0 max-w-80 cursor-pointer items-center gap-2 rounded-full border-0 bg-(--chrome-pill-fill) py-1.5 pr-3.5 pl-2 text-foreground [box-shadow:var(--shadow-head-pill)] focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:outline-none"
      >
        <span className="relative grid size-6 flex-none place-items-center rounded-full bg-(--hover-1) text-foreground">
          {projectId === null ? (
            <CoordinatorGlyph className="size-4 text-foreground" />
          ) : (
            <ProjectGlyph
              icon={activeProjectIcon}
              name={projectName ?? undefined}
              className="size-3.5 text-foreground"
            />
          )}
        </span>
        <span
          data-testid="channel-identity"
          className="min-w-0 truncate text-ui leading-5 font-medium text-foreground"
        >
          {desktopChannelIdentity ?? activeIdentityName}
        </span>
      </button>
      {!sidePanelVisible && traceProblems > 0 && (
        <div className="absolute top-1/2 right-3.5 flex -translate-y-1/2 items-center gap-2">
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
                className={CHROME_ROUND_BTN_CLS}
              />
            }
          >
            <ScrollText aria-hidden="true" className={CHROME_ROUND_ICON_CLS} strokeWidth={1.75} />
            <span data-testid="trace-badge" className="sr-only">
              {traceProblems}
            </span>
          </IconTooltip>
        </div>
      )}
    </header>
  );

  const phoneChrome = narrow && (
    <NarrowChrome
      mark={
        loaded ? (
          <ChiefStatusMark
            chief={{ ...chiefData, stream }}
            large
            className=""
            onTrace={openTrace}
          />
        ) : null
      }
      channelLabel={channelIdentityLabel({
        narrow: true,
        sidebarRailed,
        projectName,
        coordinatorLabel: t('Coordinator'),
      })}
      pane={pane}
      badge={badge}
      computers={
        <div className="flex items-center gap-3">
          {browserGlobe(true)}
          <MachineChip
            round
            machines={computers}
            open={pane === 'machines'}
            onToggle={() => togglePane('machines')}
          />
        </div>
      }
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
      <ArtifactFocusSwitch
        value={artifactFocus === 'panel' ? 'artifact' : 'chat'}
        onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
      />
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
  const artifactChatBar =
    !wide && activePane === 'artifact' && artifactFocus === 'chat' ? (
      <div
        data-testid="artifact-chat-bar"
        className="flex h-12 flex-none items-center border-b border-border px-3"
      >
        <ArtifactFocusSwitch
          value="chat"
          onChange={(next) => setArtifactFocus(next === 'artifact' ? 'panel' : 'chat')}
        />
      </div>
    ) : null;
  const load =
    live && teamId === undefined
      ? teamsQuery?.isError === true
        ? 'error'
        : 'loading'
      : surface.load;
  const modelsBlocked = modelsMissing && !setupEmpty && !setupCoveredByOfflineCard;
  const modelCatalog = useModelCatalog();
  const drawerModelControl = useThreadModelControl(chiefThreadId, modelsBlocked);
  const drawerModelParts = useComposerModel(drawerModelControl, false);
  const modelUnset =
    drawerModelControl === null ||
    needsModelSource(drawerModelControl, modelCatalog.options, modelCatalog.ready);

  const drawerSection: 'tasks' | 'computer' | 'advanced' =
    activePane === 'machines' || activePane === 'browser'
      ? 'computer'
      : activePane === 'memory' || activePane === 'made' || activePane === 'trace'
        ? 'advanced'
        : 'tasks';

  const [tabSwapped, setTabSwapped] = useState(false);
  useEffect(() => {
    if (!sidePanelVisible) setTabSwapped(false);
  }, [sidePanelVisible]);
  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    setTabSwapped(false);
    setAdvancedNavMotion(null);
    setRenamingHero(null);
    renamingProjectRef.current = null;
    if (searchParams.get('tab') !== 'scheduled') {
      setAdvancedExtraPage((prev) => (prev === 'schedules' ? null : prev));
    }
  }, [projectId, searchParams]);

  const selectDrawerSection = (section: 'tasks' | 'computer' | 'advanced') => {
    if (section !== drawerSection) setTabSwapped(true);
    setAdvancedNavMotion(null);
    setAdvancedExtraPage(null);
    const nextPane = section === 'tasks' ? 'tasks' : section === 'computer' ? 'machines' : 'memory';
    if (
      searchParams.has('memories') ||
      searchParams.has('memoryId') ||
      searchParams.get('tab') === 'scheduled'
    ) {
      const next = new URLSearchParams(searchParams);
      next.delete('memories');
      next.delete('memoryId');
      if (next.get('tab') === 'scheduled') next.delete('tab');
      next.set(PANE_PARAM, nextPane);
      setSearchParams(next, { replace: true });
      return;
    }
    openSidePane(nextPane);
  };

  const modelRoutingCard = (
    <ListCard outlined className="mb-2.5 flex-none">
      {modelUnset ? (
        <Link
          to={settingsHref('routing')}
          data-testid="panel-model-row"
          className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-meta text-foreground no-underline hover:bg-(--menu-hover)"
        >
          <span>{t('模型')}</span>
          <span className="flex items-center gap-1 text-content-secondary">
            <span>{t('未设置')}</span>
            <ChevronRight className="size-3.5 text-content-tertiary" />
          </span>
        </Link>
      ) : (
        <div
          data-testid="panel-model-row"
          className="flex min-h-10 items-center justify-between gap-2 px-3 py-1.5"
        >
          <span className="text-meta text-foreground">{t('模型')}</span>
          <div className="flex min-w-0 items-center">{drawerModelParts.chip}</div>
        </div>
      )}
    </ListCard>
  );

  const tasksBodyNode = (
    <div className="flex flex-col">
      <div className="flex flex-col">
        <TasksPaneBody
          todos={todos}
          openedTaskId={openedTaskId}
          onOpenTask={openTaskView}
          panel={{
            hosted: true,
            cleanDetails: true,
            entries: scopedTasks.entries,
            questions: scopedTasks.questions,
            projectId,
            now,
            onClose: collapsePanel,
            onOpenQuestion: openQuestion,
            addBlocked: archived === null ? null : t(ARCHIVED_PROJECT_WRITE_REASON),
            onAddTask: async (text, machineId, targetProjectId, start) => {
              const chosenProjectId = resolveTargetProjectId(targetProjectId, saveProjectId);
              if (live && chosenProjectId !== null) {
                await createTodo.mutateAsync({
                  projectId: chosenProjectId,
                  spec: text,
                  machineId,
                  start,
                });
                return start ? 'started' : 'saved';
              }
              if (surface.onSend == null) setPrefill({ text, key: Date.now() });
              else await surface.onSend(text, targetProjectId ?? projectId);
              if (narrow) collapsePanel();
              return 'sent';
            },
            machines:
              live && (saveProjectId !== null || activeProjects.length > 1) ? computers : [],
            projects: live
              ? activeProjects.map((project) => ({ id: project.id, name: project.name }))
              : [],
            defaultProjectId: saveProjectId,
            query: tasksQuery,
          }}
        />
      </div>
    </div>
  );

  const agentDisplayName = projectName ?? 'Coordinator';

  const computerBodyNode = (
    <div className="flex flex-col">
      <InlineBrowserSection
        wide={isBrowserWide}
        onToggleWide={toggleBrowserWide}
        agentName={agentDisplayName}
        scopeKey={projectId ?? 'coordinator'}
        after={
          <MachinesPanel
            machines={machines}
            onClose={() => undefined}
            query={machinesQuery}
            hosted
          />
        }
      />
    </div>
  );

  const advancedSubPane: 'overview' | 'memory-detail' | 'made' | 'trace' | 'schedules' =
    activePane === 'made'
      ? 'made'
      : activePane === 'trace'
        ? 'trace'
        : advancedExtraPage === 'schedules'
          ? 'schedules'
          : advancedExtraPage === 'memory-detail'
            ? 'memory-detail'
            : 'overview';

  const doneScopedCount = useMemo(
    () => scoped.filter((todo) => todo.hasChanges || todo.phase === 'done').length,
    [scoped],
  );

  const scopedMemoryCount = useMemo(() => {
    const rawList = memoriesQuery.data ?? [];
    const { injected, lookup } = memoriesByLayer(rawList, projectId);
    return injected.length + lookup.length;
  }, [memoriesQuery.data, projectId]);

  const activeScenarioFixture = resolveScenario(searchParams);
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
    if (
      searchParams.has('memories') ||
      searchParams.has('memoryId') ||
      searchParams.get('tab') === 'scheduled'
    ) {
      const next = new URLSearchParams(searchParams);
      next.delete('memories');
      next.delete('memoryId');
      if (next.get('tab') === 'scheduled') next.delete('tab');
      next.set(PANE_PARAM, 'memory');
      setSearchParams(next, { replace: true });
      return;
    }
    openSidePane('memory');
  };

  const advancedBodyNode = (
    <div className="flex flex-col">
      {advancedSubPane !== 'overview' ? (
        <div
          key={advancedSubPane}
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            advancedNavMotion === 'push' ? 'panel-subpage-push' : 'panel-tab-swap',
          )}
        >
          <div className="flex flex-none items-center gap-2 border-b border-border px-3 py-2">
            <button
              type="button"
              data-testid="advanced-back"
              onClick={popToAdvancedOverview}
              className="dusk-press flex h-7 cursor-pointer items-center gap-1 rounded-full border-0 bg-(--hover-1) px-2.5 text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <ChevronLeft className="size-3.5" />
              <span>{t('高级')}</span>
            </button>
            <span className="truncate text-meta font-medium text-foreground">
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
            <div data-testid="memory-side-panel" className="flex flex-col px-4 pt-1 pb-6">
              <MemoryPanel
                live={live}
                teamId={teamId}
                project={memoryProject}
                initialMemoryId={searchParams.get('memoryId')}
              />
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
            />
          ) : advancedSubPane === 'schedules' ? (
            <div className="px-3 py-3">
              <TasksScheduleList
                projectId={projectId}
                now={now}
                candidates={scopedTasks.entries
                  .filter((entry) => entry.todo.archivedAt == null)
                  .map((entry) => ({
                    id: entry.todo.id,
                    title: entry.todo.title,
                    projectId: entry.todo.projectId,
                  }))}
              />
            </div>
          ) : (
            <Suspense fallback={<DelayedThreadSkeleton />}>
              <RunTraceView
                scope={traceScope}
                runId={trace.runId}
                stepId={trace.stepId}
                onSelect={trace.select}
                onOpenConversation={openConversation}
                compact={!convPanel.maximized}
              />
            </Suspense>
          )}
        </div>
      ) : (
        <div
          className={cn(
            'flex flex-col px-3 pt-1 pb-6',
            advancedNavMotion === 'pop' && 'panel-subpage-pop',
          )}
        >
          {modelRoutingCard}
          <ListCard outlined className="flex-none">
            <button
              type="button"
              data-testid="advanced-row-memory"
              onClick={() => {
                setAdvancedNavMotion('push');
                setAdvancedExtraPage('memory-detail');
              }}
              className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <span>{t('记忆')}</span>
              <span className="flex items-center gap-1 text-content-secondary tabular-nums">
                {scopedMemoryCount > 0 && <span>{scopedMemoryCount}</span>}
                <ChevronRight className="size-3.5 text-content-tertiary" />
              </span>
            </button>
            <button
              type="button"
              data-testid="advanced-row-schedules"
              onClick={() => {
                setAdvancedNavMotion('push');
                setAdvancedExtraPage('schedules');
              }}
              className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-t border-border bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <span>{t('定时')}</span>
              <span className="flex items-center gap-1 text-content-secondary">
                <ChevronRight className="size-3.5 text-content-tertiary" />
              </span>
            </button>
            <button
              type="button"
              data-testid="advanced-row-made"
              onClick={() => {
                setAdvancedNavMotion('push');
                setAdvancedExtraPage(null);
                openSidePane('made');
              }}
              className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-t border-border bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <span>{t('成果')}</span>
              <span className="flex items-center gap-1 text-content-secondary tabular-nums">
                <span>{doneScopedCount}</span>
                <ChevronRight className="size-3.5 text-content-tertiary" />
              </span>
            </button>
            <button
              type="button"
              data-testid="advanced-row-trace"
              onPointerEnter={prefetchRunTraceRoute}
              onFocus={prefetchRunTraceRoute}
              onClick={() => {
                setAdvancedNavMotion('push');
                setAdvancedExtraPage(null);
                openSidePane('trace');
              }}
              className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-t border-border bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <span>{t('运行记录')}</span>
              <span className="flex items-center gap-1 text-content-secondary">
                <span>{traceProblems > 0 ? t('{n} 条异常', { n: traceProblems }) : t('查看')}</span>
                <ChevronRight className="size-3.5 text-content-tertiary" />
              </span>
            </button>
          </ListCard>

          <ListCard outlined className="mt-2.5 flex-none">
            <button
              type="button"
              data-testid="advanced-row-settings"
              onPointerEnter={() => {
                if (projectId !== null) prefetchProjectSettingsRoute();
                else prefetchSettingsShell();
              }}
              onFocus={() => {
                if (projectId !== null) prefetchProjectSettingsRoute();
                else prefetchSettingsShell();
              }}
              onClick={openSupervisorSettings}
              className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
            >
              <span>{projectId !== null ? t('项目设置') : t('设置')}</span>
              <ChevronRight className="size-3.5 text-content-tertiary" />
            </button>
            {projectId !== null && (
              <>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        data-testid="advanced-row-group"
                        className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-t border-border bg-transparent px-3 py-1.5 text-left text-meta text-foreground hover:bg-(--menu-hover)"
                      />
                    }
                  >
                    <span>{t('移到分组')}</span>
                    <span className="flex min-w-0 items-center gap-1 text-content-secondary">
                      {currentProjectGroup !== null && (
                        <span className="max-w-32 truncate">{currentProjectGroup}</span>
                      )}
                      <ChevronRight className="size-3.5 flex-none text-content-tertiary" />
                    </span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={6}
                    data-testid="advanced-group-menu"
                    className="w-48 rounded-xl p-1"
                  >
                    {availableGroups.map((groupName) => (
                      <DropdownMenuItem
                        key={groupName}
                        data-testid={`advanced-group-option-${groupName}`}
                        onClick={() => moveCurrentProjectToGroup(groupName)}
                        className="cursor-pointer justify-between gap-2 rounded-lg px-2.5 py-1.5 text-meta"
                      >
                        <span className="min-w-0 flex-1 truncate">{groupName}</span>
                        {currentProjectGroup === groupName && (
                          <Check className="size-3.5 flex-none text-foreground" />
                        )}
                      </DropdownMenuItem>
                    ))}
                    {currentProjectGroup !== null && (
                      <DropdownMenuItem
                        data-testid="advanced-group-remove"
                        onClick={() => moveCurrentProjectToGroup(null)}
                        className="cursor-pointer rounded-lg px-2.5 py-1.5 text-meta"
                      >
                        {t('移出分组')}
                      </DropdownMenuItem>
                    )}
                    {(availableGroups.length > 0 || currentProjectGroup !== null) && (
                      <DropdownMenuSeparator className="my-1" />
                    )}
                    <DropdownMenuItem
                      data-testid="advanced-group-new"
                      onClick={() => {
                        setNewGroupName('');
                        setNewGroupDialogOpen(true);
                      }}
                      className="cursor-pointer rounded-lg px-2.5 py-1.5 text-meta"
                    >
                      {t('新建分组')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <button
                  type="button"
                  data-testid="advanced-row-archive"
                  onClick={toggleArchiveCurrentProject}
                  className="dusk-press-soft flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-t border-border bg-transparent px-3 py-1.5 text-left text-meta text-content-secondary hover:bg-(--menu-hover) hover:text-foreground"
                >
                  <span>{archived !== null ? t('取消归档') : t('归档')}</span>
                </button>
              </>
            )}
          </ListCard>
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
                variant="ghost"
                className={DIALOG_TEXT_BUTTON}
                onClick={() => setNewGroupDialogOpen(false)}
              >
                {t('取消')}
              </Button>
              <Button
                type="button"
                data-testid="advanced-group-new-submit"
                className={DIALOG_PRIMARY_BUTTON}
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
  );

  const isArtifactPane = activePane === 'artifact' && activeFile !== null;
  const panelTitle = activePane === null ? t('侧边面板') : t(SIDE_PANEL_PANES[activePane].label);
  const browserExpandedWidth =
    typeof window !== 'undefined'
      ? Math.min(760, Math.max(540, Math.round((window.innerWidth - 264) * 0.56)))
      : 620;
  const resolvedDockSlotWidth = isArtifactPane
    ? Math.max(dockedBaseWidth, 560)
    : drawerSection === 'computer' && isBrowserWide
      ? (customWideWidth ?? browserExpandedWidth)
      : customRestWidth;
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
        onResizeWidth={(next) => {
          if (drawerSection === 'computer' && isBrowserWide) {
            setCustomWideWidth(next);
          } else {
            setCustomRestWidth(next);
          }
        }}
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
            focusSwitcher={layout.panelHidden ? null : focusSwitcher}
            onSelectFile={selectSideFile}
            onCloseFile={closeSideFile}
            onCloseOtherFiles={(key) => closeOtherTabs({ kind: 'file', key })}
            onToggleMaximized={toggleMaximized}
            onCollapse={collapsePanel}
          >
            <ArtifactBody
              target={activeFile}
              active={!layout.panelHidden}
              closePanel={collapsePanel}
            />
          </SidePanelTabBar>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              data-panel-head=""
              data-testid="side-panel-head"
              className="flex h-15 flex-none items-center gap-2 px-3.5 pt-2.5 pb-2.5"
            >
              <div className="ml-auto flex items-center gap-2">
                <IconTooltip
                  label={
                    traceProblems > 0
                      ? t('运行记录，{n} 条异常', { n: traceProblems })
                      : t('运行记录')
                  }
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
                      className={CHROME_ROUND_BTN_CLS}
                    />
                  }
                >
                  <ScrollText
                    aria-hidden="true"
                    className={CHROME_ROUND_ICON_CLS}
                    strokeWidth={1.75}
                  />
                  {traceProblems > 0 && (
                    <span data-testid="trace-badge" className="sr-only">
                      {traceProblems}
                    </span>
                  )}
                </IconTooltip>
                <IconTooltip
                  label={t('关闭')}
                  side="bottom"
                  trigger={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-panel-close=""
                      data-testid="side-panel-close"
                      aria-label={t('关闭')}
                      onClick={collapsePanel}
                      className={CHROME_ROUND_BTN_CLS}
                    />
                  }
                >
                  <X aria-hidden="true" className={CHROME_ROUND_ICON_CLS} strokeWidth={1.75} />
                </IconTooltip>
              </div>
            </div>

            <div
              data-testid="side-panel-scroll"
              className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain pb-8"
            >
              {openedTaskId === null && (
                <div className="flex flex-none flex-col items-center px-4 pt-1 pb-2 text-center">
                  <div className="size-14">
                    <ProjectIconPicker
                      icon={projectId === null ? coordinatorIcon : activeProjectIcon}
                      color={projectId === null ? null : (activeLiveProject?.color ?? null)}
                      onChange={({ icon }) => {
                        if (projectId === null) {
                          setCoordinatorIcon(icon ?? null);
                        } else if (live) {
                          patchProject.mutate({ id: projectId, body: { icon } });
                        }
                      }}
                      triggerClassName="group/hero-icon relative grid size-14 place-items-center rounded-2xl bg-(--hover-1) inset-ring-1 inset-ring-border text-foreground"
                      trigger={
                        <>
                          <span className="transition-opacity duration-140 group-hover/hero-icon:opacity-25 group-aria-expanded/hero-icon:opacity-25">
                            {projectId === null ? (
                              <CoordinatorGlyph className="size-7 text-foreground" />
                            ) : (
                              <ProjectGlyph
                                icon={activeProjectIcon}
                                name={activeIdentityName}
                                className="size-7 text-foreground"
                              />
                            )}
                          </span>
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 grid place-items-center text-foreground opacity-0 transition-opacity duration-140 group-hover/hero-icon:opacity-100 group-aria-expanded/hero-icon:opacity-100"
                          >
                            <Pencil className="size-3.5" />
                          </span>
                        </>
                      }
                    />
                  </div>

                  <h2 className="m-0 mt-2.5 flex max-w-full justify-center text-card-title font-medium text-foreground">
                    {projectId !== null && renamingHero !== null ? (
                      <input
                        ref={(node) => {
                          if (node !== null && document.activeElement !== node) node.focus();
                        }}
                        data-testid="hero-rename-input"
                        aria-label={t('项目名称')}
                        maxLength={48}
                        value={renamingHero}
                        onChange={(event) => setRenamingHero(event.target.value)}
                        onBlur={() => {
                          const target = renamingProjectRef.current;
                          renamingProjectRef.current = null;
                          const trimmed = renamingHero.trim();
                          if (
                            target !== null &&
                            target.id === projectId &&
                            trimmed !== '' &&
                            trimmed !== target.originalName
                          ) {
                            if (live)
                              patchProject.mutate({ id: target.id, body: { name: trimmed } });
                          }
                          setRenamingHero(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            event.stopPropagation();
                            renamingProjectRef.current = null;
                            setRenamingHero(null);
                          }
                        }}
                        className="max-w-56 rounded-lg border border-ring bg-transparent px-2.5 py-0.5 text-center text-card-title font-medium text-foreground outline-none"
                      />
                    ) : projectId !== null ? (
                      <button
                        type="button"
                        data-testid="hero-rename-btn"
                        onClick={() => {
                          renamingProjectRef.current = {
                            id: projectId,
                            originalName: activeIdentityName,
                          };
                          setRenamingHero(activeIdentityName);
                        }}
                        className="max-w-full cursor-text truncate rounded-lg border border-transparent bg-transparent px-2.5 py-0.5 text-card-title font-medium text-foreground transition-colors duration-120 hover:bg-(--hover-1) focus-visible:border-ring focus-visible:outline-none"
                      >
                        {activeIdentityName}
                      </button>
                    ) : (
                      <span className="truncate px-2.5 py-0.5">{activeIdentityName}</span>
                    )}
                  </h2>

                  <div className="hidden" />
                </div>
              )}

              {openedTaskId === null && (
                <div
                  role="tablist"
                  aria-label={t('面板分区')}
                  className="sticky top-0 z-10 flex flex-none justify-center gap-1 bg-background px-4 pt-1 pb-2.5"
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
                        data-testid={item.testId}
                        onClick={() => selectDrawerSection(item.value)}
                        className={cn(
                          'h-7 cursor-pointer rounded-full border-0 px-3 text-meta transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:outline-none',
                          selected
                            ? 'bg-(--hover-1) font-medium text-foreground'
                            : 'bg-transparent text-content-secondary hover:bg-(--hover-1)/70 hover:text-foreground',
                        )}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div
                key={drawerSection}
                data-testid={`drawer-body-${drawerSection}`}
                className={cn('flex flex-none flex-col', tabSwapped && 'panel-tab-swap')}
              >
                {drawerSection === 'computer'
                  ? computerBodyNode
                  : drawerSection === 'advanced'
                    ? advancedBodyNode
                    : tasksBodyNode}
              </div>
            </div>
          </div>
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
    >
      {rawWorkPanel}
    </DockedPanelSlideSlot>
  );
  const composerPlaceholder = modelsBlocked
    ? t('接入模型来源后就能发消息')
    : projectName != null
      ? t('在 {name} 里发消息', { name: projectName })
      : t('给 Coordinator 发消息');
  const archivedBar =
    archived === null ? null : (
      <ArchivedProjectBar
        state={archived}
        className="mx-auto mb-[max(var(--composer-bottom-gap),env(safe-area-inset-bottom))] w-[calc(100%-2rem)] max-w-chat"
      />
    );
  const handedOver = load === 'ready' && loadingDraft !== '';
  useEffect(() => {
    if (!handedOver) return;
    setPrefill({ text: loadingDraft, key: Date.now(), merge: true });
    setLoadingDraft('');
  }, [handedOver, loadingDraft]);
  if (channelMissing || load !== 'ready') {
    return scopeQuestions(
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <section
            ref={stageRef}
            data-testid="home-c"
            inert={layout.chatInert}
            aria-hidden={layout.chatInert || undefined}
            className={`chat-interactions relative flex min-h-0 min-w-0 flex-1 flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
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
                    draft={loadingDraft}
                    onDraftChange={setLoadingDraft}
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
                  onClick: teamId === undefined ? () => void teamsQuery?.refetch() : surface.retry,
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
          data-chat-top={!narrow && banner == null ? 'under-header' : undefined}
          inert={layout.chatInert}
          aria-hidden={layout.chatInert || undefined}
          aria-label={t('与 Coordinator 的对话')}
          className={`chat-interactions relative flex min-h-0 min-w-0 flex-1 flex-col pointer-fine:overscroll-none ${layout.chatClass}`}
        >
          {artifactChatBar}
          {paneButtons}
          {shouldShowMobileEmptyNewProject({
            narrow,
            fallbackOnly,
            setupEmpty,
            projectId,
            archived: archived !== null,
            shownProjectsCount: shownProjects.length,
          }) && (
            <div
              data-testid="mobile-empty-new-project"
              className="pointer-events-none absolute inset-x-0 top-22 z-10 flex justify-center px-5"
            >
              <Button
                type="button"
                variant="outline"
                className="pointer-events-auto min-h-11 gap-2 rounded-full bg-popover px-4 text-ui text-foreground shadow-(--e1)"
                onClick={() => navigate(mobileNewProjectHref(location.search))}
              >
                <Plus aria-hidden className="size-4" strokeWidth={1.75} />
                {t('新建项目')}
              </Button>
            </div>
          )}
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
                nav={trace}
                onOpenConversation={openConversation}
              />
            </Suspense>
          )}
          <ConversationBoundary key={channelKey} resetKey={conversationResetKey}>
            <ChiefConversation
              mentionGroups={mentionGroups}
              focusMessageId={jumpKind === 'focus' ? jumpFocusId : null}
              onFocusMessage={handleFocusMessage}
              chief={{
                ...chiefData,
                stream: conversation,
                ...(quickReplies !== undefined ? { quickReplies } : { quickReplies: [] }),
              }}
              onSend={
                archived !== null || modelsBlocked
                  ? undefined
                  : surface.onSend != null
                    ? (text: string) => surface.onSend?.(text, projectId)
                    : live
                      ? undefined
                      : () => {}
              }
              onRewind={archived === null ? surface.onRewind : undefined}
              onRetryGreeting={archived === null ? surface.onRetryGreeting : undefined}
              onWithdraw={archived === null ? surface.onWithdraw : undefined}
              unsent={archived === null ? surface.unsent : undefined}
              onStop={archived === null ? surface.onStop : undefined}
              composerReplacement={archivedBar}
              hideComposer={setupEmpty}
              earlier={surface.earlier}
              onSettings={() => {
                const hashIdx = COORDINATOR_ROUTING_HREF.indexOf('#');
                const hash = hashIdx >= 0 ? COORDINATOR_ROUTING_HREF.slice(hashIdx) : '';
                navigate({ pathname: settingsHref('routing'), search: location.search, hash });
              }}
              todoGlances={todoGlances}
              draftScope={chiefDraftKeys(draftProjectId ?? projectId).scope}
              draftStorageKey={chiefDraftKeys(draftProjectId ?? projectId).localKey}
              prefill={prefill}
              placeholder={composerPlaceholder}
              notice={
                setupStep !== null && !setupCoveredByOfflineCard ? (
                  <SetupPrompt step={setupStep} empty={setupEmpty} />
                ) : (
                  waitNotice
                )
              }
              composerRef={(node) => {
                composerRef.current = node;
              }}
            />
          </ConversationBoundary>
        </section>
        {workPanel}
      </div>
      {phoneChrome}
    </div>,
  );
}

function NarrowChrome({
  mark,
  channelLabel,
  pane,
  badge,
  computers,
}: {
  mark: ReactNode;
  channelLabel?: string | null;
  pane: WorkPane | null;
  badge: number;
  computers: ReactNode;
}) {
  const keyboardOpen = useNarrowChrome();
  return (
    <>
      <NarrowTopControls mark={mark} channelLabel={channelLabel} />
      {!keyboardOpen && <PhoneTabs pane={pane} badge={badge} computers={computers} />}
    </>
  );
}
