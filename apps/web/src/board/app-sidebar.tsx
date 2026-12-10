import { PanelLeft } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useApiMutations, useProjects, useSearchResults, useTodos } from '../api/hooks.js';
import { toDisplayTodo } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { queryPhase, withTeamsFailure } from '../components/query-state.js';
import { Button } from '../components/ui/button.js';
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import {
  applySidebarProjectOrder,
  fixtureProjects,
  setFixtureProjectArchived,
  setFixtureProjectGroup,
  useFixtureArchiveEdits,
  useFixtureGroupEdits,
  useSidebarProjectOrder,
  writeSidebarProjectOrder,
} from '../fixtures/project-archive-edits.js';
import type { FixtureSet, TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useTypeToCompose } from '../overlay/hotkeys.js';
import { SearchPanel, useSearchState } from '../overlay/search-panel.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import { toastArchived } from './archive-toast.js';
import { routeTitleLabel, useAttentionTitle } from './attention-title.js';
import { setDrawerOpen, useDrawerOpen } from './narrow-drawer.js';
import { conversationPanelKey, sidePanelStore } from './side-panel-store.js';
import {
  BoardSidebar,
  type SidebarProject,
  type SidebarProjectActions,
  type SidebarSelected,
} from './sidebar.js';
import { SidebarPeek } from './sidebar-peek.js';
import { projectStatuses, waitingProjectIds } from './sidebar-projects.js';
import { setSidebarRailed } from './sidebar-state.js';
import { needsYouBadge } from './tasks-sections.js';
import { THREAD_PARAM } from './thread-copy.js';
import { useMediaQuery, useNarrow } from './use-narrow.js';
import { useTasksView } from './use-tasks-view.js';
import { PANE_PARAM, paneOf } from './work-panel.js';

export const SIDEBAR_STORAGE_KEY = 'cairn.sidebar-collapsed';

export function conversationOf(search: string): string {
  return conversationPanelKey(new URLSearchParams(search).get('project'));
}

export function storedPaneShown(conversation: string): boolean {
  if (!sidePanelStore.isShown()) return false;
  const selected = sidePanelStore.stateOf(conversation).selected;
  return selected !== null && selected !== 'artifact';
}

export function sidePanelOpen(pathname: string, search: string, paneStored: boolean): boolean {
  if (pathname !== '/app') return false;
  const params = new URLSearchParams(search);
  return paneStored || paneOf(params.get(PANE_PARAM)) !== null || params.get(THREAD_PARAM) !== null;
}

export function useSidePanelOpen(pathname: string, search: string): boolean {
  const conversation = conversationOf(search);
  const paneStored = useSyncExternalStore(
    sidePanelStore.subscribe,
    () => storedPaneShown(conversation),
    () => false,
  );
  return sidePanelOpen(pathname, search, paneStored);
}

function readCollapsed(storage: Storage | null): boolean {
  try {
    return storage?.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export interface AppSidebarProps {
  fixture: FixtureSet;
  selected?: SidebarSelected;
  todos?: TodoRecord[];
  searchPanel?: boolean;
  onSearch?: () => void;
  menuTrigger?: boolean;
}

const SWIPE_CLOSE_PX = 60;
const DRAWER_NAV_TARGETS =
  'a[href], [data-slot="sidebar-nav-row"], [data-slot="sidebar-project-row"]';

function useDrawerSwipeClose(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    root.dataset.drawerOpen = '';
    let start: { x: number; y: number } | null = null;
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start = touch === undefined ? null : { x: touch.clientX, y: touch.clientY };
    };
    const onEnd = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      if (start === null || touch === undefined) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      start = null;
      if (dx < -SWIPE_CLOSE_PX && Math.abs(dy) < Math.abs(dx)) setDrawerOpen(false);
    };
    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchend', onEnd, { passive: true });
    return () => {
      delete root.dataset.drawerOpen;
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchend', onEnd);
    };
  }, [open]);
}

export function AppSidebar({
  fixture,
  selected = 'board',
  todos,
  searchPanel = true,
  onSearch,
  menuTrigger = true,
}: AppSidebarProps) {
  const { t } = useI18n();
  const { live, teamId, teamsQuery } = useLiveData();
  const todosQ = useTodos(teamId, live);
  const mutations = useApiMutations(teamId);
  const navigate = useNavigate();
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const [fixtureEdits, setFixtureEdits] = useState<Record<string, Partial<SidebarProject>>>({});
  const archiveEdits = useFixtureArchiveEdits();
  const groupEdits = useFixtureGroupEdits();
  const projectOrder = useSidebarProjectOrder();
  const projects: SidebarProject[] | undefined = useMemo(() => {
    if (live) {
      const mapped = (projectsQ.data ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        icon: p.icon,
        color: p.color,
        group: p.group,
        archivedAt: p.archivedAt,
      }));
      return applySidebarProjectOrder(mapped, projectOrder);
    }
    if (fixture.projectNames == null && fixture.archivedProjects == null) return undefined;
    const mapped = fixtureProjects(fixture, archiveEdits).map((project) => ({
      ...project,
      group: groupEdits.has(project.id)
        ? (groupEdits.get(project.id) ?? null)
        : (fixture.projectGroups?.[project.id] ?? null),
      ...fixture.projectAvatars?.[project.id],
      ...fixtureEdits[project.id],
    }));
    return applySidebarProjectOrder(mapped, projectOrder);
  }, [live, projectsQ.data, fixture, fixtureEdits, archiveEdits, groupEdits, projectOrder]);
  const projectsPhase = live
    ? queryPhase(withTeamsFailure(projectsQ, teamsQuery), (projectsQ.data ?? []).length === 0)
    : undefined;
  const search = useSearchState(false, '');
  const searchResults = useSearchResults(search.query, live && search.open, teamId);
  const [collapsed, setCollapsed] = useState(() => readCollapsed(safeLocalStorage()));
  const narrow = useNarrow();
  const drawerOpen = useDrawerOpen() && narrow;
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  useDrawerSwipeClose(drawerOpen);
  const location = useLocation();
  const { key: locationKey } = location;
  useEffect(() => {
    setDrawerOpen(false);
  }, [locationKey]);
  const [collapsedByHand, setCollapsedByHand] = useState(false);
  const [expandedInMedium, setExpandedInMedium] = useState(false);
  const mediumViewport = useMediaQuery('(max-width: 1280px)');
  const panelOpenNow = useSidePanelOpen(location.pathname, location.search);
  const autoRetreat = !narrow && mediumViewport && panelOpenNow;
  useEffect(() => {
    if (!autoRetreat) setExpandedInMedium(false);
  }, [autoRetreat]);
  const effectiveCollapsed = collapsed || (autoRetreat && !expandedInMedium);
  const setCollapsedExplicit = useCallback(
    (next: boolean) => {
      if (autoRetreat) {
        setExpandedInMedium(!next);
      }
      setCollapsed(next);
      setCollapsedByHand(next);
      safeSetItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
    },
    [autoRetreat],
  );
  const toggle = useCallback(() => {
    if (autoRetreat && !collapsed) {
      setExpandedInMedium((prev) => !prev);
      return;
    }
    const next = !collapsed;
    setCollapsed(next);
    setCollapsedByHand(next);
    safeSetItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
  }, [autoRetreat, collapsed]);
  const resolvedTodos = useMemo(
    () => todos ?? (live ? (todosQ.data ?? []).map(toDisplayTodo) : fixture.todos),
    [todos, live, todosQ.data, fixture.todos],
  );
  const tasks = useTasksView(fixture);
  const waiting = useMemo(() => waitingProjectIds(tasks), [tasks]);
  const statuses = useMemo(() => projectStatuses(tasks), [tasks]);
  useEffect(() => {
    setSidebarRailed(!narrow && effectiveCollapsed);
    return () => setSidebarRailed(false);
  }, [narrow, effectiveCollapsed]);
  const paramsProjectId = new URLSearchParams(location.search).get('project');
  const projectSettingsMatch = /^\/app\/project\/([^/]+)\/settings$/.exec(location.pathname);
  const titledProjectId =
    paramsProjectId ??
    (projectSettingsMatch?.[1] !== undefined && projectSettingsMatch[1] !== 'new'
      ? projectSettingsMatch[1]
      : null);
  const titledProjectName =
    titledProjectId === null
      ? null
      : (projects?.find((project) => project.id === titledProjectId)?.name ?? null);
  useAttentionTitle(
    needsYouBadge(tasks.entries, tasks.questions),
    routeTitleLabel(location.pathname, location.search, titledProjectName, t),
  );
  const { search: locationSearch } = location;
  useTypeToCompose();
  const editFixture = (id: string, patch: Partial<SidebarProject>) =>
    setFixtureEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  const leaveIfOpen = (id: string) => {
    const params = new URLSearchParams(locationSearch);
    if (params.get('project') !== id) return;
    params.delete('project');
    navigate({ pathname: '/app', search: `?${params}` });
  };
  const nameOf = (id: string) => projects?.find((project) => project.id === id)?.name;
  const inGroup = (group: string) => (projects ?? []).filter((project) => project.group === group);
  const liveActions: SidebarProjectActions = {
    reorder: (orderedIds) => {
      writeSidebarProjectOrder(orderedIds);
    },
    move: (id, group) =>
      mutations.patchProject.mutate(
        { id, body: { group } },
        { onError: (error) => toastError(t('无法移动项目。'), error) },
      ),
    archive: (id) =>
      mutations.setProjectArchived.mutate(
        { id, archived: true },
        {
          onSuccess: () => {
            const name = nameOf(id);
            if (name !== undefined) {
              toastArchived(t, name, (handlers) =>
                mutations.setProjectArchived.mutate({ id, archived: false }, handlers),
              );
            }
            leaveIfOpen(id);
          },
          onError: (error) => toastError(t('无法归档项目。'), error),
        },
      ),
    unarchive: (id) =>
      mutations.setProjectArchived.mutate(
        { id, archived: false },
        { onError: (error) => toastError(t('取消归档失败，请重试。'), error) },
      ),
    rename: async (id, name) => {
      try {
        await mutations.patchProject.mutateAsync({ id, body: { name } });
      } catch (error) {
        toastError(t('无法重命名项目。'), error);
        throw error;
      }
    },
    renameGroup: async (from, to) => {
      try {
        await Promise.all(
          inGroup(from).map((project) =>
            mutations.patchProject.mutateAsync({ id: project.id, body: { group: to } }),
          ),
        );
      } catch (error) {
        toastError(t('无法重命名分组。'), error);
        throw error;
      }
    },
    ungroup: (group) => {
      const ids = inGroup(group).map((p) => p.id);
      if (ids.length === 0) return;
      Promise.all(
        ids.map((id) => mutations.patchProject.mutateAsync({ id, body: { group: null } })),
      )
        .then(() => {
          toastSuccess(t('已解散分组「{group}」', { group }), {
            label: t('撤销'),
            onClick: () => {
              void Promise.all(
                ids.map((id) => mutations.patchProject.mutateAsync({ id, body: { group } })),
              ).catch((error: unknown) => toastError(t('无法撤销解散分组。'), error));
            },
          });
        })
        .catch((error: unknown) => toastError(t('无法移动项目。'), error));
    },
  };
  const fixtureActions: SidebarProjectActions = {
    reorder: (orderedIds) => {
      writeSidebarProjectOrder(orderedIds);
    },
    move: (id, group) => {
      setFixtureProjectGroup(id, group);
      editFixture(id, { group });
    },
    archive: (id) => {
      setFixtureProjectArchived(id, Date.now());
      const name = nameOf(id);
      if (name !== undefined) toastArchived(t, name, () => setFixtureProjectArchived(id, null));
      leaveIfOpen(id);
    },
    unarchive: (id) => setFixtureProjectArchived(id, null),
    rename: async (id, name) => {
      editFixture(id, { name });
    },
    renameGroup: async (from, to) => {
      for (const project of inGroup(from)) {
        setFixtureProjectGroup(project.id, to);
        editFixture(project.id, { group: to });
      }
    },
    ungroup: (group) => {
      const ids = inGroup(group).map((p) => p.id);
      if (ids.length === 0) return;
      for (const id of ids) {
        setFixtureProjectGroup(id, null);
        editFixture(id, { group: null });
      }
      toastSuccess(t('已解散分组「{group}」', { group }), {
        label: t('撤销'),
        onClick: () => {
          for (const id of ids) {
            setFixtureProjectGroup(id, group);
            editFixture(id, { group });
          }
        },
      });
    },
  };
  const previews = useMemo(() => {
    const map = new Map<string, string>();
    const strip = (raw: string) =>
      raw
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    const latestOf = (
      items: readonly import('../fixtures/records.js').ChiefStreamItem[] | undefined,
    ) => {
      if (!items) return null;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (!item) continue;
        if (item.kind === 'robot' && (item.markdown ?? '').trim() !== '') {
          return strip(item.markdown ?? '');
        }
        if (item.kind === 'streaming' && (item.text ?? '').trim() !== '') {
          return strip(item.text ?? '');
        }
        if (item.kind === 'user' && item.text.trim() !== '') return strip(item.text);
      }
      return null;
    };
    const coordLine = latestOf(fixture.chief?.stream);
    if (coordLine) map.set('coordinator', coordLine);
    for (const [id, ch] of Object.entries(fixture.chiefChannels ?? {})) {
      const line = latestOf(ch.stream);
      if (line) map.set(id, line);
    }
    return map;
  }, [fixture.chief?.stream, fixture.chiefChannels]);
  const sidebarProps = {
    waiting,
    onSearch: onSearch ?? (() => search.setOpen(true)),
    selected,
    projects,
    statuses,
    previews,
    actions: live ? liveActions : projects === undefined ? undefined : fixtureActions,
    projectsState:
      projectsPhase === 'loading' || projectsPhase === 'error' ? projectsPhase : undefined,
    onRetryProjects: () => {
      if (projectsQ.data === undefined && teamId === undefined) void teamsQuery?.refetch();
      else void projectsQ.refetch();
    },
  };
  return (
    <>
      {narrow ? (
        <>
          {menuTrigger && (
            <IconTooltip
              label={t('展开侧边栏')}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  className="app-menu-trigger desktop-titlebar-no-drag fixed top-[calc(0.375rem+var(--titlebar-safe-top))] left-1 z-(--z-floating) size-11 text-content-secondary"
                  aria-expanded={drawerOpen}
                  onClick={() => setDrawerOpen(true)}
                />
              }
            >
              <PanelLeft className="size-5.5" strokeWidth={1.75} />
            </IconTooltip>
          )}
          <Dialog open={drawerOpen} onOpenChange={setDrawerOpen}>
            <DialogContent
              showCloseButton={false}
              initialFocus={(openType) => openType !== 'touch'}
              onClickCapture={(event) => {
                const target = event.target as Element;
                if (target.closest(DRAWER_NAV_TARGETS) != null) closeDrawer();
              }}
              className="app-drawer top-0 left-0 flex h-full w-[85vw] max-w-[85vw] translate-x-0 translate-y-0 gap-0 rounded-none bg-(--sidebar-surface) p-0 ring-0 duration-(--dur-overlay) ease-(--ease-out-strong) sm:max-w-[85vw] data-open:slide-in-from-left data-open:zoom-in-100 data-closed:duration-(--dur-fast) data-closed:slide-out-to-left data-closed:zoom-out-100 [&>.board-sidebar]:w-full"
            >
              <DialogTitle className="sr-only">{t('侧边栏')}</DialogTitle>
              <BoardSidebar
                {...sidebarProps}
                collapsed={false}
                onToggle={closeDrawer}
                onSearch={() => {
                  closeDrawer();
                  sidebarProps.onSearch();
                }}
              />
            </DialogContent>
          </Dialog>
        </>
      ) : (
        <>
          {effectiveCollapsed && (
            <SidebarPeek armed={!collapsedByHand} onExpand={toggle}>
              {null}
            </SidebarPeek>
          )}
          <BoardSidebar
            collapsed={effectiveCollapsed}
            onToggle={toggle}
            onSetCollapsed={setCollapsedExplicit}
            {...sidebarProps}
          />
        </>
      )}
      {searchPanel && (
        <SearchPanel
          open={search.open}
          fixture={live ? { ...fixture, todos: resolvedTodos, now: Date.now() } : fixture}
          query={search.query}
          onQuery={search.setQuery}
          onClose={() => search.setOpen(false)}
          server={live ? searchResults.data : undefined}
          serverQueryText={live ? searchResults.settledQuery : undefined}
          serverQuery={live ? searchResults : undefined}
        />
      )}
    </>
  );
}
