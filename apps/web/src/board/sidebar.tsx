import { BRAND, type PatchProjectBody, type ProjectColor, type ProjectIcon } from '@cairn/shared';
import { PROJECT_ID, PROJECT_NAME } from '@fixtures/core.js';
import { QueryClientContext } from '@tanstack/react-query';
import { cn } from 'cn';
import {
  ChevronRight,
  Laptop,
  PanelLeft,
  Plus,
  RotateCcw,
  Search,
  Server,
  Settings,
} from 'lucide-react';
import {
  type CSSProperties,
  memo,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Link, type NavigateFunction, type To, useLocation, useNavigate } from 'react-router';
import { useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { PlaceMenu, usePlacesNeedYou } from '../components/accounts/place-menu.js';
import { useSidebarActiveFlip } from '../components/continuity-motion.js';
import { Disclosure } from '../components/disclosure.js';
import { FeedbackDialog } from '../components/feedback-dialog.js';
import { createdHere, useArrivals } from '../components/growth.js';
import {
  ICON_BTN,
  ICON_BTN_ICON,
  TOOLBAR_GLYPH_FRAMED,
  TOOLBAR_GLYPH_OPEN,
  TOOLBAR_GLYPH_STACKED,
} from '../components/icon-tooltip.js';
import { DelayedGate } from '../components/loading-frames.js';
import { SidebarNavRow } from '../components/shell/sidebar-nav-row.js';
import {
  railMarkClass,
  SIDEBAR_ROW,
  SIDEBAR_ROW_ACTION,
  SIDEBAR_ROW_RAIL,
  SIDEBAR_ROW_REST,
  SidebarProjectGroupHeader,
  SidebarProjectRow,
  SidebarProjectRowSkeleton,
  type SidebarRename,
  SidebarRowTip,
} from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { Kbd } from '../components/ui/kbd.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { CoordinatorGlyph } from '../coordinator/chief-status-mark.js';
import { useI18n } from '../i18n/provider.js';
import { type KeyedCommandId, keyAria, keyLabel, useKeyCommand } from '../keymap/keymap.js';
import {
  prefetchNewProjectRoute,
  prefetchProjectChannel,
  prefetchProjectSettingsRoute,
  prefetchSettingsShell,
} from '../lib/route-prefetch-bus.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import { defaultSettingsHref } from '../settings/settings-href.js';
import { projectSwitchSearch } from './conversation-params.js';
import { DesktopUpdateButton } from './desktop-update.js';
import { DRAWER_SECTION_LABEL, ROW_STACK } from './drawer-rows.js';
import { coordinatorSearch } from './open-composer.js';
import { isArchivedProject } from './project-archive.js';
import { SidebarAccount } from './sidebar-account.js';
import { useSidebarArchiveFocus } from './sidebar-archive-focus.js';
import { SidebarGroupMenu, SidebarProjectMenu } from './sidebar-project-menu.js';
import { writeSidebarProjectOrder } from './sidebar-project-order.js';
import { type ProjectStatus, sidebarProjects } from './sidebar-projects.js';
import { useSheetToolbarSlot } from './sidebar-state.js';
import { WebDeployRefreshButton } from './web-deploy-refresh-button.js';
import { TASKS_TAB_PARAM } from './work-panel.js';

export type SidebarSelected =
  | 'board'
  | 'none'
  | '/app/resources/skills'
  | '/app/resources/mcp-servers'
  | '/app/resources/secrets'
  | '/app/resources/machines'
  | '/app/resources/providers'
  | '/app/resources/model-routing';

export interface SidebarProject {
  id: string;
  name: string;
  icon?: ProjectIcon | null | undefined;
  color?: ProjectColor | null | undefined;
  group?: string | null | undefined;
  archivedAt?: number | null | undefined;
}

export interface SidebarProjectActions {
  reorder?: (orderedIds: readonly string[]) => void;
  move: (id: string, group: string | null) => void;
  setIcon: (id: string, patch: Pick<PatchProjectBody, 'icon' | 'color'>) => void;
  archive: (id: string) => void;
  unarchive: (id: string) => void;
  rename: (id: string, name: string) => Promise<void>;
  renameGroup: (from: string, to: string) => Promise<void>;
  ungroup: (group: string) => void;
}

const CANON_PROJECTS: readonly SidebarProject[] = [{ id: PROJECT_ID, name: PROJECT_NAME }];

interface BoardSidebarProps {
  collapsed?: boolean;
  inDrawer?: boolean;
  onToggle?: () => void;
  onSetCollapsed?: (collapsed: boolean) => void;
  onSearch: () => void;
  selected?: SidebarSelected;
  projects?: SidebarProject[];
  waiting?: ReadonlySet<string>;
  statuses?: ReadonlyMap<string, ProjectStatus>;
  needsYou?: number;
  actions?: SidebarProjectActions;
  projectsState?: 'loading' | 'error';
  onRetryProjects?: () => void;
}

export const GROUP_STORAGE_KEYS = {
  groups: 'cairn.sidebarGroupsCollapsed',
} as const;

export const ARCHIVED_SECTION_OPEN_KEY = 'cairn.sidebarArchivedOpen';

function readArchivedSectionOpen(storage: Storage | null): boolean {
  try {
    return storage?.getItem(ARCHIVED_SECTION_OPEN_KEY) === '1';
  } catch (error) {
    console.debug('cairn: failed reading archived open preference', error);
    return false;
  }
}

const DRAG_THRESHOLD_PX = 5;
const TOUCH_DRAG_HOLD_MS = 250;
const SLIDE_MS = 180;
const SLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const LIFT_SCALE = '1.02';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function swallowNextClick(held: boolean): void {
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const release = () => {
    window.setTimeout(() => window.removeEventListener('click', swallow, true), 0);
  };
  window.addEventListener('click', swallow, true);
  if (!held) {
    release();
    return;
  }
  const up = () => {
    window.removeEventListener('pointerup', up, true);
    release();
  };
  window.addEventListener('pointerup', up, true);
}

interface RowDragSession {
  projectId: string;
  wrapper: HTMLElement;
  listEl: HTMLElement;
  pointerId: number;
  startIndex: number;
  targetIndex: number;
  originTop: number;
  rowHeight: number;
  stepPitch: number;
  grabOffset: number;
  minTop: number;
  maxTop: number;
  clientY: number;
  items: { id: string; el: HTMLElement; top: number; height: number }[];
  frame: number;
  held: boolean;
  restore: () => void;
}

function useSidebarProjectDrag(onCommitListOrder: (listIds: readonly string[]) => void) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const commitRef = useRef(onCommitListOrder);
  commitRef.current = onCommitListOrder;
  const sessionRef = useRef<RowDragSession | null>(null);
  const pendingCleanupRef = useRef<(() => void) | null>(null);
  const cancelLiftRef = useRef<(() => boolean) | null>(null);
  const settlingRef = useRef(false);
  useKeyCommand(
    'sidebar.cancelDrag',
    () => cancelLiftRef.current?.() ?? false,
    draggingId !== null,
  );

  useEffect(
    () => () => {
      pendingCleanupRef.current?.();
      sessionRef.current?.restore();
    },
    [],
  );

  const paintSiblings = (s: RowDragSession, animate: boolean) => {
    const slide =
      animate && !prefersReducedMotion() ? `transform ${SLIDE_MS}ms ${SLIDE_EASE}` : 'none';
    for (let i = 0; i < s.items.length; i += 1) {
      const entry = s.items[i];
      if (!entry || entry.id === s.projectId) continue;
      let shift = 0;
      if (s.targetIndex > s.startIndex && i > s.startIndex && i <= s.targetIndex) {
        shift = -s.stepPitch;
      } else if (s.targetIndex < s.startIndex && i >= s.targetIndex && i < s.startIndex) {
        shift = s.stepPitch;
      }
      entry.el.style.transition = slide;
      entry.el.style.transform = shift !== 0 ? `translate3d(0, ${shift}px, 0)` : '';
    }
  };

  const stepKeyboard = useCallback((projectId: string, listIds: readonly string[], dir: -1 | 1) => {
    const idx = listIds.indexOf(projectId);
    const nextIdx = idx + dir;
    if (idx < 0 || nextIdx < 0 || nextIdx >= listIds.length) return;
    const reordered = [...listIds];
    const [picked] = reordered.splice(idx, 1);
    if (picked === undefined) return;
    reordered.splice(nextIdx, 0, picked);
    commitRef.current(reordered);
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `[data-sidebar-project-id="${CSS.escape(projectId)}"] [data-slot="sidebar-project-row"]`,
        )
        ?.focus();
    });
  }, []);

  const onRowPointerDown = useCallback(
    (projectId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0 || settlingRef.current || sessionRef.current !== null) return;
      if ((event.target as Element | null)?.closest('[data-sidebar-no-drag]') !== null) return;
      const wrapper = event.currentTarget.closest<HTMLElement>('[data-sidebar-project-id]');
      if (wrapper === null) return;
      const listEl = wrapper.parentElement;
      if (listEl === null) return;
      const isTouch = event.pointerType === 'touch';
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      let lastY = startY;
      let armed = !isTouch;
      let holdTimer: number | null = null;
      let lifted = false;

      const clearHoldTimer = () => {
        if (holdTimer !== null) {
          window.clearTimeout(holdTimer);
          holdTimer = null;
        }
      };

      const cleanupPending = () => {
        clearHoldTimer();
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        window.removeEventListener('blur', onWindowBlur);
        if (pendingCleanupRef.current === cleanupPending) {
          pendingCleanupRef.current = null;
        }
        if (cancelLiftRef.current === cancelLift) {
          cancelLiftRef.current = null;
        }
      };

      const settle = (cancelled: boolean) => {
        const s = sessionRef.current;
        if (s === null) return;
        cancelAnimationFrame(s.frame);
        sessionRef.current = null;
        settlingRef.current = true;
        cleanupPending();
        swallowNextClick(s.held);
        const moved = !cancelled && s.targetIndex !== s.startIndex;
        if (!moved) {
          s.targetIndex = s.startIndex;
        }
        const animate = !prefersReducedMotion();
        paintSiblings(s, true);
        const landingDelta = (s.targetIndex - s.startIndex) * s.stepPitch;
        s.wrapper.style.transition = animate
          ? `transform ${SLIDE_MS}ms ${SLIDE_EASE}, scale ${SLIDE_MS}ms ${SLIDE_EASE}`
          : 'none';
        s.wrapper.style.transform =
          landingDelta !== 0 ? `translate3d(0, ${landingDelta}px, 0)` : '';
        s.wrapper.style.scale = '';
        const finish = () => {
          const ordered = s.items.map((item) => item.id);
          if (moved) {
            const [picked] = ordered.splice(s.startIndex, 1);
            if (picked !== undefined) ordered.splice(s.targetIndex, 0, picked);
          }
          flushSync(() => {
            if (moved) commitRef.current(ordered);
            setDraggingId(null);
          });
          s.restore();
          settlingRef.current = false;
        };
        if (animate) window.setTimeout(finish, SLIDE_MS);
        else finish();
      };

      const tick = () => {
        const s = sessionRef.current;
        if (s === null) return;
        const rawTop = s.clientY - s.grabOffset;
        const clampedTop = Math.max(s.minTop, Math.min(s.maxTop, rawTop));
        const midY = clampedTop + s.rowHeight / 2;
        let nextTarget = s.items.length - 1;
        for (let i = 0; i < s.items.length; i += 1) {
          const item = s.items[i];
          if (item && midY < item.top + item.height / 2) {
            nextTarget = i;
            break;
          }
        }
        if (nextTarget !== s.targetIndex) {
          s.targetIndex = nextTarget;
          paintSiblings(s, true);
        }
        s.wrapper.style.transform = `translate3d(0, ${clampedTop - s.originTop}px, 0)`;
        s.frame = requestAnimationFrame(tick);
      };

      const lift = (currentY: number) => {
        const rowNodes = [
          ...listEl.querySelectorAll<HTMLElement>(':scope > [data-sidebar-project-id]'),
        ];
        if (rowNodes.length <= 1) {
          cleanupPending();
          return;
        }
        const items = rowNodes.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            id: el.dataset.sidebarProjectId ?? '',
            el,
            top: rect.top,
            height: rect.height,
          };
        });
        const startIndex = items.findIndex((item) => item.id === projectId);
        const startEntry = items[startIndex];
        const firstEntry = items[0];
        const lastEntry = items[items.length - 1];
        if (startIndex < 0 || !startEntry || !firstEntry || !lastEntry) {
          cleanupPending();
          return;
        }
        const secondEntry = items[1];
        const stepPitch =
          secondEntry && firstEntry
            ? Math.max(startEntry.height, secondEntry.top - firstEntry.top)
            : startEntry.height + 2;
        lifted = true;
        const prevCursor = document.body.style.cursor;
        const prevSelect = document.body.style.userSelect;
        document.body.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';
        if (!prefersReducedMotion()) {
          wrapper.style.scale = LIFT_SCALE;
        }
        wrapper.style.transition = 'scale 120ms cubic-bezier(0.2, 0, 0, 1)';
        const restore = () => {
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevSelect;
          for (const item of items) {
            item.el.style.transition = '';
            item.el.style.transform = '';
            item.el.style.scale = '';
          }
        };
        const session: RowDragSession = {
          projectId,
          wrapper,
          listEl,
          pointerId,
          startIndex,
          targetIndex: startIndex,
          originTop: startEntry.top,
          rowHeight: startEntry.height,
          stepPitch,
          grabOffset: startY - startEntry.top,
          minTop: firstEntry.top - 4,
          maxTop: lastEntry.top + 4,
          clientY: currentY,
          items,
          frame: 0,
          held: true,
          restore,
        };
        sessionRef.current = session;
        setDraggingId(projectId);
        session.frame = requestAnimationFrame(tick);
      };

      const onMove = (moveEvt: PointerEvent) => {
        if (moveEvt.pointerId !== pointerId) return;
        lastY = moveEvt.clientY;
        if (!armed) {
          if (Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY) >= DRAG_THRESHOLD_PX) {
            cleanupPending();
          }
          return;
        }
        if (!lifted) {
          if (Math.abs(moveEvt.clientY - startY) < DRAG_THRESHOLD_PX) return;
          lift(moveEvt.clientY);
          return;
        }
        if (sessionRef.current !== null) {
          sessionRef.current.clientY = moveEvt.clientY;
        }
      };

      const onUp = (upEvt: PointerEvent) => {
        if (upEvt.pointerId !== pointerId) return;
        if (!lifted) {
          cleanupPending();
          return;
        }
        if (sessionRef.current !== null) sessionRef.current.held = false;
        settle(false);
      };

      const onCancel = (cancelEvt: PointerEvent) => {
        if (cancelEvt.pointerId !== pointerId) return;
        if (!lifted) {
          cleanupPending();
          return;
        }
        if (sessionRef.current !== null) sessionRef.current.held = false;
        settle(true);
      };

      const cancelLift = () => {
        if (!lifted || sessionRef.current === null) return false;
        settle(true);
        return true;
      };

      const onWindowBlur = () => {
        if (!lifted) {
          cleanupPending();
          return;
        }
        if (sessionRef.current !== null) sessionRef.current.held = false;
        settle(true);
      };

      pendingCleanupRef.current = cleanupPending;
      cancelLiftRef.current = cancelLift;
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
      window.addEventListener('blur', onWindowBlur);
      if (isTouch) {
        holdTimer = window.setTimeout(() => {
          holdTimer = null;
          armed = true;
          if (!lifted && sessionRef.current === null) lift(lastY);
        }, TOUCH_DRAG_HOLD_MS);
      }
    },
    [],
  );

  return { draggingId, onRowPointerDown, stepKeyboard };
}

const NOTHING_WAITING: ReadonlySet<string> = new Set();
const NO_STATUSES: ReadonlyMap<string, ProjectStatus> = new Map();

function readGroupsCollapsed(storage: Storage | null): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(GROUP_STORAGE_KEYS.groups) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((name) => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

const STROKE = 1.75;

const FOCUS =
  'outline-none focus-visible:[outline:var(--focus-width)_solid_var(--focus-ring)] focus-visible:outline-offset-0';

const SEARCH_OPEN_DIM_CURRENT =
  '[html[data-search-open]_&_[aria-current=page]]:bg-transparent [html[data-search-open]_&_[aria-current=page]]:shadow-none [html[data-search-open]_&_[aria-current=page]]:text-content-secondary';

// Toolbar and footer icons are Rex's plate-less ink-2 glyphs; the shared press rules paint the 28px square plate.
const SIDEBAR_ICON_BTN = `${ICON_BTN} ${FOCUS}`;

function SidebarTip({
  label,
  hint,
  side = 'top',
  disabled = false,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  side?: 'top' | 'bottom' | 'right';
  disabled?: boolean;
  children: ReactElement;
}) {
  if (disabled) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side={side} sideOffset={side === 'right' ? 8 : 6}>
        {label}
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

function FooterIcon({
  label,
  to,
  testId,
  onIntent,
  command,
  disabled = false,
  children,
}: {
  label: string;
  to: To;
  testId?: string;
  onIntent?: () => void;
  command?: KeyedCommandId;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <SidebarTip
      label={label}
      hint={command === undefined ? undefined : <Kbd>{keyLabel(command)}</Kbd>}
      disabled={disabled}
    >
      <Link
        to={to}
        aria-label={label}
        aria-keyshortcuts={command === undefined ? undefined : keyAria(command)}
        data-testid={testId}
        onPointerEnter={onIntent}
        onFocus={onIntent}
        className={cn(SIDEBAR_ICON_BTN, 'no-underline')}
      >
        {children}
      </Link>
    </SidebarTip>
  );
}

function useRowRename(label: string, save: (name: string) => Promise<void> | undefined) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const rename: SidebarRename | null = editing
    ? {
        label,
        onCancel: () => setEditing(false),
        onCommit: (next) => {
          setEditing(false);
          setPending(next);
          Promise.resolve(save(next))
            .catch(() => undefined)
            .finally(() => setPending(null));
        },
      }
    : null;
  return { rename, pending, start: () => setEditing(true) };
}

function GroupHeaderItem({
  name,
  expanded,
  count,
  waiting,
  spaced,
  rail,
  onToggle,
  actions,
}: {
  name: string;
  expanded: boolean;
  count: number;
  waiting: string | null;
  spaced: boolean;
  rail: boolean;
  onToggle: () => void;
  actions: SidebarProjectActions | undefined;
}) {
  const { t } = useI18n();
  const { rename, pending, start } = useRowRename(t('分组名称'), (next) =>
    actions?.renameGroup(name, next),
  );
  return (
    <SidebarProjectGroupHeader
      name={pending ?? name}
      expanded={expanded}
      count={count}
      waiting={waiting}
      spaced={spaced}
      rail={rail}
      onToggle={onToggle}
      rename={rename}
      menu={
        actions === undefined ? undefined : (
          <SidebarGroupMenu name={name} onRename={start} onUngroup={() => actions.ungroup(name)} />
        )
      }
    />
  );
}

const ProjectRowItem = memo(function ProjectRowItem({
  row,
  waiting,
  working,
  rail,
  status,
  archived,
  active,
  plain,
  navigate,
  actionsRef,
  groupNames,
  conversationKey,
  grow,
  dragging,
  onRowPointerDown,
  onRowKeyDown,
  onPrefetch,
}: {
  grow: boolean;
  row: SidebarProject;
  waiting: string | null;
  working: boolean;
  rail: boolean;
  status: string | null;
  archived: string | null;
  active: boolean;
  plain: string;
  navigate: NavigateFunction;
  actionsRef: RefObject<SidebarProjectActions | undefined> | null;
  groupNames: readonly string[];
  conversationKey: string | null;
  dragging?: boolean;
  onRowPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onRowKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onPrefetch?: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const { rename, pending, start } = useRowRename(t('项目名称'), (next) =>
    actionsRef?.current?.rename(row.id, next),
  );
  const archivedRow = isArchivedProject(row);
  const name = pending ?? row.name;
  let menu: ReactNode;
  if (actionsRef !== null && archivedRow) {
    menu = (
      <SidebarTip label={t('取消归档')}>
        <Button
          type="button"
          variant="ghost"
          data-sidebar-no-drag=""
          data-testid={`sidebar-unarchive-${row.id}`}
          aria-label={t('取消归档')}
          onClick={(event) => {
            event.stopPropagation();
            actionsRef.current?.unarchive(row.id);
          }}
          className={SIDEBAR_ROW_ACTION}
        >
          <RotateCcw strokeWidth={STROKE} />
        </Button>
      </SidebarTip>
    );
  } else if (actionsRef !== null) {
    menu = (
      <SidebarProjectMenu
        name={row.name}
        icon={row.icon}
        color={row.color}
        group={row.group ?? null}
        groupNames={groupNames}
        conversationKey={conversationKey}
        onRename={start}
        onIcon={(patch) => actionsRef.current?.setIcon(row.id, patch)}
        onMove={(group) => actionsRef.current?.move(row.id, group)}
        onSettings={() => navigate({ pathname: `/app/project/${row.id}/settings`, search: plain })}
        onArchive={() => actionsRef.current?.archive(row.id)}
      />
    );
  }
  return (
    <SidebarProjectRow
      rowId={archivedRow ? undefined : row.id}
      dragging={dragging}
      onRowPointerDown={archivedRow ? undefined : onRowPointerDown}
      onRowKeyDown={archivedRow ? undefined : onRowKeyDown}
      name={name}
      icon={row.icon}
      waiting={waiting}
      working={working}
      rail={rail}
      status={status}
      archived={archived}
      active={active}
      onClick={() =>
        navigate(
          { pathname: '/app', search: projectSwitchSearch(plain, row.id) },
          { flushSync: true },
        )
      }
      onPointerEnter={() => onPrefetch?.(row.id)}
      onFocus={() => onPrefetch?.(row.id)}
      menu={menu}
      rename={rename}
      grow={grow}
    />
  );
});

export function BoardSidebar({
  collapsed = false,
  inDrawer = false,
  onToggle,
  onSetCollapsed,
  onSearch,
  selected = 'board',
  projects,
  waiting = NOTHING_WAITING,
  statuses = NO_STATUSES,
  needsYou = 0,
  actions,
  projectsState,
  onRetryProjects,
}: BoardSidebarProps) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const qc = useContext(QueryClientContext) ?? undefined;
  const navigate = useNavigate();
  const { search, pathname } = useLocation();
  const baseParams = new URLSearchParams(search);
  const projectParam = pathname === '/app' ? baseParams.get('project') : null;
  baseParams.delete('project');
  baseParams.delete('chat');
  baseParams.delete(TASKS_TAB_PARAM);
  const plain = `?${baseParams}`;
  const newProjectTarget = { pathname: '/app/project/new', search: coordinatorSearch(search) };
  const coordinatorTarget = { pathname: '/app', search: coordinatorSearch(search) };
  const allProjects = projects ?? CANON_PROJECTS;
  const layout = useMemo(() => sidebarProjects(allProjects, 'active'), [allProjects]);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackReturnFocus, setFeedbackReturnFocus] = useState<HTMLElement | undefined>(
    undefined,
  );
  const openFeedback = (opener?: HTMLElement) => {
    setFeedbackReturnFocus(opener);
    setFeedbackOpen(true);
  };
  const [archivedSectionOpen, setArchivedSectionOpen] = useState(() =>
    readArchivedSectionOpen(safeLocalStorage()),
  );
  const toggleArchivedSection = useCallback(() => {
    setArchivedSectionOpen((prev) => {
      const next = !prev;
      safeSetItem(ARCHIVED_SECTION_OPEN_KEY, next ? '1' : '0');
      return next;
    });
  }, []);
  const archivedRows = useMemo(() => allProjects.filter(isArchivedProject), [allProjects]);
  const activeProject = allProjects.some((row) => row.id === projectParam) ? projectParam : null;
  const waitingLabel = t('有任务在等你');
  const archivedLabel = t('已归档');
  const statusText = (id: string) => {
    const status = statuses.get(id);
    if (status === undefined) return waiting.has(id) ? waitingLabel : null;
    return status.kind === 'working'
      ? t('{n} 个运行中', { n: status.count })
      : `${t(status.word)} · ${t(status.what.key, status.what.params)}`;
  };
  const actionsRef = useRef(actions);
  const commitListOrder = useCallback(
    (reorderedSubset: readonly string[]) => {
      const subsetSet = new Set(reorderedSubset);
      let cursor = 0;
      const merged = allProjects.map((proj) => {
        if (!subsetSet.has(proj.id)) return proj.id;
        const replacement = reorderedSubset[cursor];
        cursor += 1;
        return replacement ?? proj.id;
      });
      if (actionsRef.current?.reorder !== undefined) {
        actionsRef.current.reorder(merged);
      } else {
        writeSidebarProjectOrder(merged);
      }
    },
    [allProjects],
  );
  const { draggingId, onRowPointerDown, stepKeyboard } = useSidebarProjectDrag(commitListOrder);
  const arrived = useArrivals(
    allProjects.map((row) => row.id),
    projectsState === undefined,
  );
  const groupNames = useMemo(() => layout.groups.map((group) => group.name), [layout.groups]);
  const projectRows = (rows: readonly SidebarProject[]) => {
    const listIds = rows.map((item) => item.id);
    return rows.map((row) => {
      const archivedRow = isArchivedProject(row);
      const draggable = !collapsed && !archivedRow && rows.length > 1;
      return (
        <ProjectRowItem
          key={row.id}
          row={row}
          rail={collapsed}
          waiting={!archivedRow && waiting.has(row.id) ? waitingLabel : null}
          working={!archivedRow && statuses.get(row.id)?.kind === 'working'}
          status={archivedRow ? null : statusText(row.id)}
          archived={archivedRow ? archivedLabel : null}
          active={activeProject === row.id}
          plain={plain}
          navigate={navigate}
          actionsRef={actions === undefined ? null : actionsRef}
          groupNames={groupNames}
          conversationKey={activeProject}
          grow={arrived.has(row.id) && !createdHere(row.id)}
          dragging={draggingId === row.id}
          onRowPointerDown={draggable ? (event) => onRowPointerDown(row.id, event) : undefined}
          onRowKeyDown={
            draggable
              ? (event) => {
                  if (!event.altKey) return;
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  stepKeyboard(row.id, listIds, event.key === 'ArrowUp' ? -1 : 1);
                }
              : undefined
          }
          onPrefetch={
            live && qc !== undefined && teamId !== undefined
              ? (projectId) => {
                  prefetchProjectChannel(qc, teamId, projectId);
                  prefetchProjectSettingsRoute(qc, teamId);
                }
              : undefined
          }
        />
      );
    });
  };
  const [groupsCollapsed, setGroupsCollapsed] = useState(() =>
    readGroupsCollapsed(safeLocalStorage()),
  );
  const toggleGroup = useCallback((name: string) => {
    setGroupsCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      safeSetItem(GROUP_STORAGE_KEYS.groups, JSON.stringify([...next]));
      return next;
    });
  }, []);
  const navRef = useRef<HTMLElement | null>(null);
  const railOpenedGroupRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const opened = railOpenedGroupRef.current;
    railOpenedGroupRef.current = null;
    if (opened === null || groupsCollapsed.has(opened)) return;
    navRef.current
      ?.querySelector<HTMLElement>(
        `[data-group="${CSS.escape(opened)}"] [data-slot="sidebar-project-row"]`,
      )
      ?.focus();
  }, [groupsCollapsed]);
  // One row is current: the one whose content the sheet shows. A project the list does not know (the sheet says it was
  // not found) or one still loading leaves every row unselected; the Coordinator is current only on its own home.
  const coordinatorActive = selected === 'board' && projectParam === null;
  useSidebarActiveFlip(navRef, `${pathname}:${activeProject ?? ''}`);

  const settingsTarget = { pathname: defaultSettingsHref(), search: plain };
  const machinesQ = useMachines(teamId, live);
  const machines = machinesQ.data ?? [];
  const activePlace = machines.find((m) => m.online) ?? machines[0] ?? null;
  const placesNeedYou = usePlacesNeedYou();

  const SIDEBAR_W_KEY = 'cairn.sidebar-width';
  const SIDEBAR_RAIL_W = 84;
  const SIDEBAR_MIN_W = 200;
  const SIDEBAR_MAX_W = 400;
  // The default width is the `--sidebar-w` token (styles/shadcn.css); a dragged width overrides it in this browser.
  const tokenSidebarWidth = () => {
    if (typeof document === 'undefined') return SIDEBAR_MIN_W;
    const token = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'),
    );
    return Number.isFinite(token) ? token : SIDEBAR_MIN_W;
  };
  const AVATARS_BELOW = 160;

  interface EdgeDrag {
    avatars: boolean;
    following: boolean;
  }

  const nextEdgeDrag = (drag: EdgeDrag, wanted: number, from: number): EdgeDrag => {
    if (wanted < AVATARS_BELOW) return { avatars: true, following: false };
    if (drag.avatars) return { avatars: false, following: false };
    return { avatars: false, following: drag.following || wanted >= from };
  };

  const holdPageCursor = useCallback((held: boolean) => {
    if (typeof document === 'undefined') return;
    document.body.style.cursor = held ? 'col-resize' : '';
    document.body.style.userSelect = held ? 'none' : '';
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const raw = Number(safeLocalStorage()?.getItem(SIDEBAR_W_KEY) ?? Number.NaN);
    return Number.isFinite(raw)
      ? Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, Math.round(raw)))
      : tokenSidebarWidth();
  });
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const [resizing, setResizing] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const snapTimerRef = useRef<number | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const recordArchiveFocus = useSidebarArchiveFocus(sidebarRef, navRef, allProjects, collapsed);
  useLayoutEffect(() => {
    if (actions === undefined) {
      actionsRef.current = undefined;
      return;
    }
    const visibleActiveIds = [
      ...layout.ungrouped.map((row) => row.id),
      ...layout.groups.flatMap((group) =>
        groupsCollapsed.has(group.name) ? [] : group.projects.map((row) => row.id),
      ),
    ];
    const archivedIds = archivedRows.map((row) => row.id);
    actionsRef.current = {
      ...actions,
      archive: (id) => {
        recordArchiveFocus('archive', id, visibleActiveIds);
        actions.archive(id);
      },
      unarchive: (id) => {
        recordArchiveFocus('unarchive', id, archivedIds);
        actions.unarchive(id);
      },
    };
  });
  const dragSidebarRef = useRef<{
    pointerId: number;
    state: EdgeDrag;
    from: number;
  } | null>(null);

  const triggerSnapTransition = useCallback(() => {
    if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
    setSnapping(true);
    snapTimerRef.current = window.setTimeout(() => {
      snapTimerRef.current = null;
      setSnapping(false);
    }, 300);
  }, []);

  const applyCollapsedChange = useCallback(
    (nextCollapsed: boolean) => {
      if (onSetCollapsed !== undefined) {
        onSetCollapsed(nextCollapsed);
      } else if (nextCollapsed !== collapsed) {
        onToggle?.();
      }
    },
    [collapsed, onSetCollapsed, onToggle],
  );

  const triggerRailExpand = useCallback(() => {
    triggerSnapTransition();
    applyCollapsedChange(false);
  }, [applyCollapsedChange, triggerSnapTransition]);

  useEffect(
    () => () => {
      if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
      holdPageCursor(false);
    },
    [holdPageCursor],
  );

  useEffect(() => {
    if (!resizing) return;
    const onWindowBlur = () => {
      if (dragSidebarRef.current === null) return;
      dragSidebarRef.current = null;
      setResizing(false);
      holdPageCursor(false);
    };
    window.addEventListener('blur', onWindowBlur);
    return () => window.removeEventListener('blur', onWindowBlur);
  }, [holdPageCursor, resizing]);

  const onSidebarResizeDown = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (document.documentElement.dataset.computerEnlarged === 'true') return;
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startFrom = sidebarWidthRef.current;
    dragSidebarRef.current = {
      pointerId: event.pointerId,
      state: { avatars: collapsed, following: !collapsed },
      from: startFrom,
    };
    setResizing(true);
    holdPageCursor(true);
  };

  const onSidebarResizeMove = (event: ReactPointerEvent<HTMLHRElement>) => {
    const current = dragSidebarRef.current;
    if (
      current === null ||
      current.pointerId !== event.pointerId ||
      !event.currentTarget.hasPointerCapture(event.pointerId)
    ) {
      return;
    }
    const left = sidebarRef.current?.getBoundingClientRect().left ?? 0;
    const wanted = event.clientX - left;
    const next = nextEdgeDrag(current.state, wanted, current.from);

    if (next.avatars !== current.state.avatars) {
      triggerSnapTransition();
      if (next.avatars) {
        sidebarWidthRef.current = current.from;
        setSidebarWidth(current.from);
      }
      applyCollapsedChange(next.avatars);
    }
    current.state = next;

    if (next.following) {
      const viewportCap =
        typeof window === 'undefined'
          ? SIDEBAR_MAX_W
          : Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, window.innerWidth - 320));
      const clamped = Math.max(SIDEBAR_MIN_W, Math.min(viewportCap, Math.round(wanted)));
      if (clamped !== sidebarWidthRef.current) {
        sidebarWidthRef.current = clamped;
        sidebarRef.current?.style.setProperty('--sidebar-w', `${clamped}px`);
        setSidebarWidth(clamped);
        event.currentTarget.setAttribute('aria-valuenow', String(clamped));
      }
    }
  };

  const onSidebarResizeEnd = (event: ReactPointerEvent<HTMLHRElement>) => {
    const ended = dragSidebarRef.current;
    if (ended === null || ended.pointerId !== event.pointerId) return;
    dragSidebarRef.current = null;
    setResizing(false);
    holdPageCursor(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    safeSetItem(SIDEBAR_W_KEY, String(sidebarWidthRef.current));
  };

  const ungroupedSpaced = layout.ungrouped.length > 0 || projectsState !== undefined;
  const hasProjectList =
    layout.ungrouped.length > 0 || layout.groups.length > 0 || projectsState !== undefined;
  const sheetToolbarSlot = useSheetToolbarSlot();

  // The toggle lives in the team row unfolded and in the sheet's title row folded, so folding or unfolding unmounts the
  // button. When it had focus (clicked, Enter, Space or ⌘\ on it), focus follows it to its new place instead of falling
  // to the page; focus that already went elsewhere stays there.
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const toggleFocusedRef = useRef(false);
  const toggleHost = collapsed ? sheetToolbarSlot : null;
  const shownToggleHostRef = useRef(toggleHost);
  useLayoutEffect(() => {
    if (shownToggleHostRef.current === toggleHost) return;
    shownToggleHostRef.current = toggleHost;
    const active = document.activeElement;
    const dropped = active === null || active === document.body;
    if (toggleFocusedRef.current && dropped) toggleRef.current?.focus();
  }, [toggleHost]);
  const toggleLabel = collapsed ? t('展开侧边栏') : t('收起侧边栏');
  const sidebarToggle = (
    <SidebarTip
      label={toggleLabel}
      hint={<Kbd>{keyLabel('sidebar.toggle')}</Kbd>}
      side="bottom"
      disabled={inDrawer}
    >
      <Button
        ref={toggleRef}
        type="button"
        variant="ghost"
        size="icon"
        data-testid="sidebar-toggle"
        aria-label={toggleLabel}
        aria-keyshortcuts={keyAria('sidebar.toggle')}
        onFocus={() => {
          toggleFocusedRef.current = true;
        }}
        onBlur={() => {
          toggleFocusedRef.current = false;
        }}
        onClick={() => {
          if (collapsed) {
            triggerRailExpand();
            return;
          }
          triggerSnapTransition();
          applyCollapsedChange(true);
        }}
        className={SIDEBAR_ICON_BTN}
      >
        <PanelLeft {...TOOLBAR_GLYPH_FRAMED} />
      </Button>
    </SidebarTip>
  );
  const searchButton = (
    <SidebarTip label={<Kbd>{keyLabel('search.toggle')}</Kbd>} side="bottom" disabled={inDrawer}>
      <Button
        variant="ghost"
        size="icon"
        data-testid="sidebar-search-btn"
        className={cn('sidebar-search', SIDEBAR_ICON_BTN)}
        aria-label={t('搜索')}
        onClick={onSearch}
      >
        <Search {...TOOLBAR_GLYPH_FRAMED} />
      </Button>
    </SidebarTip>
  );
  const newProjectButton = (
    <SidebarTip label={t('新建项目')} side="bottom" disabled={inDrawer}>
      <Link
        to={newProjectTarget}
        data-testid="sidebar-new-top"
        aria-label={t('新建项目')}
        onPointerEnter={prefetchNewProjectRoute}
        onFocus={prefetchNewProjectRoute}
        className={cn(SIDEBAR_ICON_BTN, 'no-underline')}
      >
        <Plus {...TOOLBAR_GLYPH_OPEN} />
      </Link>
    </SidebarTip>
  );
  const settingsIntent = () => {
    prefetchSettingsShell(qc, live ? teamId : undefined);
  };

  return (
    <aside
      ref={sidebarRef}
      data-collapsed={collapsed ? 'true' : undefined}
      data-sidebar-resizing={resizing && !snapping ? 'true' : undefined}
      style={
        {
          '--sidebar-w': `${collapsed ? SIDEBAR_RAIL_W : sidebarWidth}px`,
        } as CSSProperties
      }
      // No surface of its own: the sidebar is the window (L0) the board shell paints, so the first sheet's outside
      // hairline and shadow show beside it, as in Rex.
      className={cn(
        'board-sidebar relative z-(--z-docked) flex w-(--sidebar-w) flex-none flex-col border-0 bg-transparent',
        resizing && !snapping
          ? 'transition-none'
          : 'transition-[width] duration-(--dur-sidebar) ease-(--ease-panel)',
        SEARCH_OPEN_DIM_CURRENT,
      )}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Rex's toolbar row: 50px (twice --corner-line), so its icons centre on the 25px line the mac traffic lights
            sit on; the sidebar toggle leads on the icon column, the rest sit right on a 30px pitch. Folded, the row
            stays 50px and empty (the traffic lights' place) and its toggle, search and new move to the start of the
            sheet's title row (direction A). */}
        <div
          data-testid="team-row"
          data-tauri-drag-region="deep"
          className="sidebar-team-row flex h-[calc(var(--corner-line)*2)] flex-none items-center gap-0.5 px-2.5 text-foreground"
        >
          <span className="sr-only sidebar-team-name voice-title text-title leading-none">
            {BRAND.manifestName}
          </span>
          {!collapsed && (
            <>
              {sidebarToggle}
              <span aria-hidden="true" className="h-full min-w-0 flex-1" />
              <PlaceMenu
                machines={machines}
                search={plain}
                trigger={
                  <SidebarTip
                    label={activePlace !== null ? activePlace.displayName : t('切换执行机')}
                    side="bottom"
                    disabled={inDrawer}
                  >
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          data-testid="sidebar-place-switcher"
                          aria-label={
                            placesNeedYou ? t('切换执行机：有账号需要处理') : t('切换执行机')
                          }
                          className={SIDEBAR_ICON_BTN}
                        />
                      }
                    >
                      <span className="relative flex">
                        {activePlace?.kind === 'local' ? (
                          <Laptop {...TOOLBAR_GLYPH_OPEN} />
                        ) : (
                          <Server {...TOOLBAR_GLYPH_STACKED} />
                        )}
                        {placesNeedYou && (
                          <span
                            aria-hidden
                            data-slot="needs-you-dot"
                            data-testid="place-needs-you"
                            className={cn(
                              railMarkClass(false),
                              '-top-0.75 bottom-auto bg-(--card-button)',
                            )}
                          />
                        )}
                      </span>
                    </DropdownMenuTrigger>
                  </SidebarTip>
                }
              />
              {searchButton}
              {newProjectButton}
            </>
          )}
        </div>
        {collapsed &&
          sheetToolbarSlot !== null &&
          createPortal(
            <>
              {sidebarToggle}
              {searchButton}
              {newProjectButton}
            </>,
            sheetToolbarSlot,
          )}

        {/* One list for both widths (direction A): the rail is the same rows narrowed to 44px capsules, so every icon
            keeps the height it has unfolded. Coordinator first, then the `项目列表` section label, then the projects. */}
        <div className="nav-edge-fade-scope relative flex min-h-0 flex-1 flex-col">
          <nav
            ref={navRef}
            data-rail={collapsed ? '' : undefined}
            className="nav-edge-fade-source flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-2 pt-1 pb-2"
          >
            <SidebarNavRow
              icon={<CoordinatorGlyph className="size-4" />}
              label={t('Coordinator')}
              active={coordinatorActive}
              rail={collapsed}
              count={needsYou}
              status={needsYou > 0 ? t('{n} 件等你', { n: needsYou }) : null}
              onClick={() => navigate(coordinatorTarget, { flushSync: true })}
            />
            {hasProjectList && (
              <h2
                data-testid="sidebar-projects-label"
                className={cn(DRAWER_SECTION_LABEL, 'mt-2.5 flex-none', collapsed && 'invisible')}
              >
                {t('项目列表')}
              </h2>
            )}
            {projectsState === 'loading' && (
              <div
                data-testid="sidebar-projects-loading"
                aria-busy="true"
                className="flex min-h-26 flex-col gap-0.5"
              >
                <span className="sr-only">{t('正在加载项目')}</span>
                <DelayedGate active>
                  <SidebarProjectRowSkeleton rail={collapsed} />
                  <SidebarProjectRowSkeleton rail={collapsed} />
                  <SidebarProjectRowSkeleton rail={collapsed} />
                </DelayedGate>
              </div>
            )}
            {projectsState === 'error' &&
              (collapsed ? (
                <div className="flex flex-none justify-center">
                  <SidebarRowTip content={`${t('项目未能加载')} · ${t('重试')}`}>
                    <Button
                      variant="ghost"
                      data-testid="sidebar-projects-error"
                      aria-label={t('重试')}
                      aria-description={t('项目未能加载')}
                      onClick={onRetryProjects}
                      className={cn(SIDEBAR_ROW, SIDEBAR_ROW_RAIL, SIDEBAR_ROW_REST)}
                    >
                      <RotateCcw className="size-4" strokeWidth={STROKE} />
                    </Button>
                  </SidebarRowTip>
                </div>
              ) : (
                <div
                  data-testid="sidebar-projects-error"
                  className="flex h-(--row-h) items-center gap-2 pr-1 pl-3 text-ui text-content-secondary"
                >
                  <span className="min-w-0 flex-1">{t('项目未能加载')}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-ui"
                    onClick={onRetryProjects}
                  >
                    {t('重试')}
                  </Button>
                </div>
              ))}
            {layout.ungrouped.length > 0 && (
              <div data-testid="sidebar-projects-list" className={ROW_STACK}>
                {projectRows(layout.ungrouped)}
              </div>
            )}
            {layout.groups.map((group, index) => {
              const expanded = !groupsCollapsed.has(group.name);
              const previous = layout.groups[index - 1];
              const spaced =
                previous === undefined
                  ? ungroupedSpaced
                  : !groupsCollapsed.has(previous.name) && previous.projects.length > 0;
              return (
                <div key={group.name} data-group={group.name} className="flex flex-col">
                  <GroupHeaderItem
                    name={group.name}
                    expanded={expanded}
                    count={group.projects.length}
                    waiting={
                      group.projects.some((row) => waiting.has(row.id)) ? waitingLabel : null
                    }
                    spaced={spaced}
                    rail={collapsed}
                    onToggle={() => {
                      // Opened from the rail, the folder leaves the rail: keyboard focus moves on to the group's first
                      // project instead of falling to the page.
                      railOpenedGroupRef.current =
                        collapsed && !expanded && navRef.current?.contains(document.activeElement)
                          ? group.name
                          : null;
                      toggleGroup(group.name);
                    }}
                    actions={actions}
                  />
                  <Disclosure open={expanded} contentClassName={cn(ROW_STACK, 'pt-0.5')}>
                    {projectRows(group.projects)}
                  </Disclosure>
                </div>
              );
            })}
            {!collapsed && archivedRows.length > 0 && projectsState === undefined && (
              <div data-testid="sidebar-archived-section" className="mt-1 flex flex-none flex-col">
                <button
                  type="button"
                  data-testid="sidebar-archived-toggle"
                  aria-expanded={archivedSectionOpen}
                  onClick={toggleArchivedSection}
                  className={cn(
                    'flex h-7 w-full cursor-pointer items-center gap-1 rounded-full border-0 bg-transparent pr-2 pl-3 text-left text-caption text-content-secondary hover:bg-sidebar-hover hover:text-foreground',
                    FOCUS,
                  )}
                >
                  <span>{t('已归档')}</span>
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'size-4 flex-none transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                      archivedSectionOpen && 'rotate-90',
                    )}
                    strokeWidth={STROKE}
                  />
                  {!archivedSectionOpen && (
                    <span className="tabular-nums">{archivedRows.length}</span>
                  )}
                </button>
                <Disclosure open={archivedSectionOpen} contentClassName={cn(ROW_STACK, 'pt-0.5')}>
                  {projectRows(archivedRows)}
                </Disclosure>
              </div>
            )}
          </nav>
          <div aria-hidden="true" className="nav-edge-fade nav-edge-fade-top" />
          <div aria-hidden="true" className="nav-edge-fade nav-edge-fade-bottom" />
        </div>

        {/* Rex's footer: plate-less ink-2 icons centred 25px from the left and the bottom (the corner line). */}
        {collapsed ? (
          <div
            data-testid="sidebar-footer"
            className="flex flex-none flex-col items-center gap-2 px-2 pt-1 pb-3"
          >
            <SidebarTip
              label={t('设置')}
              hint={<Kbd>{keyLabel('settings.open')}</Kbd>}
              side="right"
              disabled={inDrawer}
            >
              <Link
                to={settingsTarget}
                data-testid="sidebar-settings"
                aria-label={t('设置')}
                aria-keyshortcuts={keyAria('settings.open')}
                onPointerEnter={settingsIntent}
                onFocus={settingsIntent}
                className={cn(SIDEBAR_ICON_BTN, 'no-underline')}
              >
                <Settings className={ICON_BTN_ICON} strokeWidth={STROKE} />
              </Link>
            </SidebarTip>
            <SidebarAccount compact onFeedback={openFeedback} />
          </div>
        ) : (
          <div
            data-testid="sidebar-footer"
            className="flex h-[calc(var(--corner-line)*2)] flex-none items-center gap-1 pr-2.5 pl-2"
          >
            <div className="flex min-w-0 flex-1 items-center">
              <SidebarAccount onFeedback={openFeedback} />
            </div>
            <div className="flex flex-none items-center gap-0.5">
              <WebDeployRefreshButton
                iconClassName={ICON_BTN_ICON}
                idleClassName={SIDEBAR_ICON_BTN}
              />
              <DesktopUpdateButton iconClassName={ICON_BTN_ICON} idleClassName={SIDEBAR_ICON_BTN} />
              <FooterIcon
                label={t('设置')}
                testId="sidebar-settings"
                to={settingsTarget}
                onIntent={settingsIntent}
                command="settings.open"
                disabled={inDrawer}
              >
                <Settings className={ICON_BTN_ICON} strokeWidth={STROKE} />
              </FooterIcon>
            </div>
          </div>
        )}
      </div>

      {!inDrawer && (
        <hr
          aria-orientation="vertical"
          aria-label={t('拖动调宽')}
          aria-valuemin={SIDEBAR_RAIL_W}
          aria-valuemax={SIDEBAR_MAX_W}
          aria-valuenow={collapsed ? SIDEBAR_RAIL_W : sidebarWidth}
          tabIndex={0}
          data-testid="sidebar-resize-handle"
          onPointerDown={onSidebarResizeDown}
          onPointerMove={onSidebarResizeMove}
          onPointerUp={onSidebarResizeEnd}
          onPointerCancel={onSidebarResizeEnd}
          onDoubleClick={() => {
            if (collapsed) {
              triggerRailExpand();
              return;
            }
            triggerSnapTransition();
            const fallback = tokenSidebarWidth();
            sidebarWidthRef.current = fallback;
            setSidebarWidth(fallback);
            safeLocalStorage()?.removeItem(SIDEBAR_W_KEY);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            if (collapsed) {
              if (event.key === 'ArrowRight') triggerRailExpand();
              return;
            }
            if (event.key === 'ArrowLeft' && sidebarWidthRef.current <= SIDEBAR_MIN_W) {
              triggerSnapTransition();
              applyCollapsedChange(true);
              return;
            }
            const delta = event.key === 'ArrowRight' ? 16 : -16;
            const next = Math.min(
              SIDEBAR_MAX_W,
              Math.max(SIDEBAR_MIN_W, sidebarWidthRef.current + delta),
            );
            sidebarWidthRef.current = next;
            setSidebarWidth(next);
            safeSetItem(SIDEBAR_W_KEY, String(next));
          }}
          className="absolute inset-y-0 -right-1.5 z-(--z-panel-max) m-0 h-auto w-3 cursor-col-resize touch-none border-0 bg-transparent p-0 after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 after:bg-transparent focus-visible:after:bg-(--focus-ring)"
        />
      )}
      <FeedbackDialog
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        route={pathname}
        {...(feedbackReturnFocus !== undefined ? { returnFocusTo: feedbackReturnFocus } : {})}
      />
    </aside>
  );
}
