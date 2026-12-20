import type { ConversationModel, TopModel } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../api/client.js';
import {
  useApiMutations,
  useChief,
  useInstance,
  useMachines,
  useProjects,
  useSearchResults,
  useTasks,
  useTodos,
} from '../api/hooks.js';
import { mapMachines, toDisplayTodo } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { AppSidebar } from '../board/app-sidebar.js';
import type { ArchivedProjectState } from '../board/archived-project-bar.js';
import { holdFirstRunFrame, setupShown } from '../board/first-run-checklist-model.js';
import {
  FirstRunFrame,
  firstRunRemembered,
  firstRunSkipped,
  rememberFirstRun,
  setFirstRunSkipped,
  useFirstRunSetup,
} from '../board/first-run-state.js';
import { retryableLazy } from '../components/subtree-error-boundary.js';

const FirstRunSetup = retryableLazy(
  () => import('../board/first-run-setup.js').then((m) => ({ default: m.FirstRunSetup })),
  { warmup: false },
);

import { withoutClosed } from '@fixtures/deletions.js';
import {
  fixtureProjects,
  setFixtureProjectArchived,
  useFixtureArchiveEdits,
} from '@fixtures/project-archive-edits.js';
import { resolveScenario } from '@fixtures/scenario.js';
import {
  InlineHtmlKeepAliveHost,
  InlineHtmlKeepAliveProvider,
} from '../board/artifact/inline-html-keepalive.js';
import { withoutConversationParams } from '../board/conversation-params.js';
import { HomeC } from '../board/home-c.js';
import { MESSAGE_PARAM } from '../board/message-jump.js';
import { NotificationBanner, useNotificationBanner } from '../board/notify-banner.js';
import { ProjectNotFound, ProjectsFailed, ProjectsLoading } from '../board/project-not-found.js';
import { type SuggestableProject, suggestProjects } from '../board/project-suggestions.js';
import {
  DISMISSED_QUOTA_STORAGE_KEY,
  type DismissedQuotaState,
  dismissQuotaLanes,
  parseDismissedQuotaState,
  pruneDismissedQuotaState,
  QuotaNotice,
  quotaNoticeInfo,
  serializeDismissedQuotaState,
  visibleQuotaInfos,
} from '../board/quota-notice.js';
import { SheetTitleRow } from '../board/sheet-toolbar-slot.js';
import { useTasksView } from '../board/use-tasks-view.js';
import type { QueryLike } from '../components/query-state.js';
import { SHEET, SHEET_ROW } from '../components/sheet.js';
import { toast, toastError } from '../components/ui/toaster.js';
import { useChiefRoot } from '../coordinator/chief-root.js';
import { useI18n } from '../i18n/provider.js';
import { SearchPanel, useSearchState } from '../overlay/search-panel.js';

function readDismissedQuotaStorage(): DismissedQuotaState {
  try {
    return parseDismissedQuotaState(window.localStorage.getItem(DISMISSED_QUOTA_STORAGE_KEY));
  } catch {
    return {};
  }
}

function writeDismissedQuotaStorage(state: DismissedQuotaState): void {
  try {
    const serialized = serializeDismissedQuotaState(state);
    if (serialized === null) window.localStorage.removeItem(DISMISSED_QUOTA_STORAGE_KEY);
    else window.localStorage.setItem(DISMISSED_QUOTA_STORAGE_KEY, serialized);
  } catch (err) {
    console.debug('localStorage unavailable:', err);
  }
}

export const BoardPage = memo(function BoardPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { live, teamId } = useLiveData();
  const fixture = resolveScenario(searchParams);
  const scenarioKey = searchParams.toString();
  const { t } = useI18n();
  const archiveEdits = useFixtureArchiveEdits();
  const { surface: chief } = useChiefRoot();
  const qc = useQueryClient();

  const todosQ = useTodos(teamId, live);
  const tasksQ = useTasks(teamId, live);
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const machinesQ = useMachines(teamId, live);
  const chiefQ = useChief(teamId, live);
  const mutations = useApiMutations(teamId);
  const instanceQ = useInstance(live);

  const homeProjectId = searchParams.get('project');
  const liveProject = live ? (projectsQ.data ?? []).find((p) => p.id === homeProjectId) : undefined;
  const fixtureList = useMemo(
    () => (live ? [] : fixtureProjects(fixture, archiveEdits)),
    [live, fixture, archiveEdits],
  );
  const fixtureProject = fixtureList.find((p) => p.id === homeProjectId);
  const fixtureActive = useMemo(
    () => fixtureList.filter((project) => project.archivedAt === null),
    [fixtureList],
  );
  const homeProjectName =
    homeProjectId === null ? null : ((live ? liveProject?.name : fixtureProject?.name) ?? null);
  const homeArchived =
    homeProjectId !== null &&
    (live ? liveProject?.archivedAt != null : fixtureProject?.archivedAt != null);
  const chiefChannel = chief.channel;
  const resolvedProjectId = homeProjectId ?? chiefChannel?.projectId ?? null;
  const resolvedProjectName = homeProjectName ?? chiefChannel?.projectName ?? null;
  const projectArchived = homeArchived || chiefChannel?.projectArchived === true;
  const threadArchived = chiefChannel?.threadArchived === true;
  const archivedProjectId =
    (homeArchived ? homeProjectId : null) ??
    (chiefChannel?.projectArchived === true ? chiefChannel.projectId : null);
  const unarchivePending = mutations.setProjectArchived.isPending;
  const mutateSetProjectArchived = mutations.setProjectArchived.mutate;
  const onUnarchive = useCallback(() => {
    if (archivedProjectId === null) return;
    if (!live) {
      setFixtureProjectArchived(archivedProjectId, null);
      return;
    }
    mutateSetProjectArchived(
      { id: archivedProjectId, archived: false },
      { onError: (error) => toastError(t('取消归档失败，请重试。'), error) },
    );
  }, [archivedProjectId, live, mutateSetProjectArchived, t]);
  const archivedState = useMemo<ArchivedProjectState | null>(
    () =>
      !projectArchived && !threadArchived
        ? null
        : {
            pending: unarchivePending,
            ...(archivedProjectId !== null ? { onUnarchive } : {}),
            ...(projectArchived ? {} : { text: t('这个对话已归档。') }),
          },
    [projectArchived, threadArchived, unarchivePending, archivedProjectId, onUnarchive, t],
  );
  const projectLookup =
    homeProjectId === null || homeProjectName !== null || (!live && fixture.projectNames == null)
      ? 'resolved'
      : live && teamId === undefined && instanceQ.isError
        ? 'failed'
        : !live || projectsQ.data !== undefined
          ? 'unknown'
          : projectsQ.isError
            ? 'failed'
            : 'loading';
  const now = live ? Math.floor(Date.now() / 10_000) * 10_000 : fixture.now;

  const fixtureTodos = useMemo(() => withoutClosed(fixture.todos), [fixture]);
  const liveTodos = useMemo(() => (todosQ.data ?? []).map(toDisplayTodo), [todosQ.data]);
  const todos = live ? liveTodos : fixtureTodos;
  const tasks = useTasksView(fixture);
  const machines = useMemo(
    () => (live ? mapMachines(machinesQ.data ?? []) : fixture.resources?.machines),
    [live, machinesQ.data, fixture],
  );

  const knownProjects: SuggestableProject[] = useMemo(() => {
    const lastActive = new Map<string, number>();
    for (const todo of todos) {
      if (todo.projectId == null) continue;
      lastActive.set(todo.projectId, Math.max(lastActive.get(todo.projectId) ?? 0, todo.phaseAt));
    }
    const listed = live
      ? (projectsQ.data ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          icon: p.icon,
          color: p.color,
        }))
      : Object.entries(fixture.projectNames ?? {}).map(([id, name]) => ({
          id,
          name,
          ...fixture.projectAvatars?.[id],
        }));
    return listed.map((p) => ({ ...p, lastActiveAt: lastActive.get(p.id) ?? 0 }));
  }, [live, projectsQ.data, fixture, todos]);

  const search = useSearchState(fixture.ui?.searchOpen === true, fixture.ui?.searchQuery ?? '');
  const searchResults = useSearchResults(search.query, live && search.open, teamId);
  const notifyBanner = useNotificationBanner(fixture.ui?.notificationBanner === true, live);

  const archivedProjectIds = useMemo(
    () =>
      new Set(
        (projectsQ.data ?? [])
          .filter((project) => project.archivedAt != null)
          .map((project) => project.id),
      ),
    [projectsQ.data],
  );
  const [fixtureSwitchedIds, setFixtureSwitchedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    void scenarioKey;
    setFixtureSwitchedIds(new Set());
  }, [scenarioKey]);
  const effectiveTodos = useMemo(
    () =>
      live || fixtureSwitchedIds.size === 0
        ? todos
        : todos.map((item) =>
            fixtureSwitchedIds.has(item.id) ? { ...item, quotaWait: null } : item,
          ),
    [live, fixtureSwitchedIds, todos],
  );
  // Work that cannot run waits above the composer (C32).
  const quotaInfos = useMemo(
    () => quotaNoticeInfo(effectiveTodos, archivedProjectIds),
    [effectiveTodos, archivedProjectIds],
  );
  const [dismissedQuota, setDismissedQuota] =
    useState<DismissedQuotaState>(readDismissedQuotaStorage);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== DISMISSED_QUOTA_STORAGE_KEY && event.key !== null) return;
      setDismissedQuota(parseDismissedQuotaState(event.newValue));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const quotaDataLoaded = !live || (todosQ.data !== undefined && projectsQ.data !== undefined);
  useEffect(() => {
    if (!quotaDataLoaded) return;
    setDismissedQuota((prior) => {
      const next = pruneDismissedQuotaState(prior, effectiveTodos, archivedProjectIds, quotaInfos);
      if (next !== prior) writeDismissedQuotaStorage(next);
      return next;
    });
  }, [quotaDataLoaded, effectiveTodos, archivedProjectIds, quotaInfos]);
  const visibleQuota = useMemo(
    () => visibleQuotaInfos(quotaInfos, dismissedQuota),
    [quotaInfos, dismissedQuota],
  );
  const dismissQuotaNotice = useCallback(() => {
    if (visibleQuota === null) return;
    setDismissedQuota((prior) => {
      const next = dismissQuotaLanes(prior, visibleQuota);
      writeDismissedQuotaStorage(next);
      return next;
    });
  }, [visibleQuota]);
  const [switchingQuotaModels, setSwitchingQuotaModels] = useState(false);
  const switchQuotaModels = useCallback(
    async (model: TopModel, todoIds: string[]) => {
      if (todoIds.length === 0 || switchingQuotaModels) return;
      if (!live) {
        setFixtureSwitchedIds((prior) => {
          const next = new Set(prior);
          for (const id of todoIds) next.add(id);
          return next;
        });
        return;
      }
      setSwitchingQuotaModels(true);
      try {
        const results = await Promise.allSettled(
          todoIds.map((todoId) =>
            api.put<ConversationModel>(`/api/todos/${encodeURIComponent(todoId)}/model`, {
              model,
            }),
          ),
        );
        void qc.invalidateQueries({ queryKey: ['todos', teamId] });
        void qc.invalidateQueries({ queryKey: ['tasks', teamId] });
        void qc.invalidateQueries({ queryKey: ['oar-session'] });
        void qc.invalidateQueries({ queryKey: ['task-model'] });
        let switched = 0;
        let pending = 0;
        const rejected: PromiseRejectedResult[] = [];
        for (const result of results) {
          if (result.status === 'rejected') {
            rejected.push(result);
          } else if (result.value.out === null) {
            switched += 1;
          } else {
            pending += 1;
          }
        }
        if (rejected.length > 0) {
          if (switched + pending === 0) {
            toastError(t('换模型失败，请重试。'), rejected[0]?.reason);
          } else {
            toast.error(
              t('已切换 {switched} 个任务，另有 {failed} 个任务切换失败。', {
                switched: switched + pending,
                failed: rejected.length,
              }),
            );
          }
        } else if (pending > 0) {
          if (switched > 0) {
            toast.info(
              t('已切换 {switched} 个任务，另有 {pending} 个任务已保存模型，执行机就绪后继续。', {
                switched,
                pending,
              }),
            );
          } else {
            toast.info(t('已保存新模型，当前没有可立即接手的在线执行机，就绪后自动继续。'));
          }
        }
      } finally {
        setSwitchingQuotaModels(false);
      }
    },
    [live, qc, switchingQuotaModels, t, teamId],
  );
  const waitNotice = useMemo(
    () =>
      visibleQuota !== null ? (
        <QuotaNotice
          infos={visibleQuota}
          onDismiss={dismissQuotaNotice}
          onSwitchModel={switchQuotaModels}
          switching={switchingQuotaModels}
        />
      ) : undefined,
    [visibleQuota, dismissQuotaNotice, switchQuotaModels, switchingQuotaModels],
  );
  const setup = useFirstRunSetup({ onlyWhenEmpty: true });
  const [setupSkipped, setSetupSkipped] = useState(firstRunSkipped);
  const notifyBannerActionsRef = useRef({
    enable: notifyBanner.enable,
    dismiss: notifyBanner.dismiss,
  });
  notifyBannerActionsRef.current = {
    enable: notifyBanner.enable,
    dismiss: notifyBanner.dismiss,
  };
  const onNotifyEnable = useCallback(() => notifyBannerActionsRef.current.enable(), []);
  const onNotifyDismiss = useCallback(() => notifyBannerActionsRef.current.dismiss(), []);
  const homeBanner = useMemo(
    () =>
      notifyBanner.visible ? (
        <NotificationBanner onEnable={onNotifyEnable} onDismiss={onNotifyDismiss} />
      ) : undefined,
    [notifyBanner.visible, onNotifyEnable, onNotifyDismiss],
  );
  const setupHome = live && homeProjectId === null;
  const setupDecision = setupShown({
    projects: setup.projects,
    progress: setup.progress,
    macPending: setup.mac.pending,
    skipped: setupSkipped,
  });
  const showSetup = setupHome && setupDecision === true;
  useEffect(() => {
    if (setupHome && setupDecision !== undefined) rememberFirstRun(setupDecision);
  }, [setupHome, setupDecision]);
  useEffect(() => {
    if (projectLookup !== 'unknown' || homeProjectId === null || !searchParams.has(MESSAGE_PARAM))
      return;
    const next = new URLSearchParams(searchParams);
    next.delete(MESSAGE_PARAM);
    setSearchParams(next, { replace: true });
  }, [projectLookup, homeProjectId, searchParams, setSearchParams]);
  const setSearchOpen = search.setOpen;
  const openSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);
  const closeSearch = useCallback(() => setSearchOpen(false), [setSearchOpen]);
  const stableMachinesQuery = useMemo<QueryLike | undefined>(
    () =>
      live
        ? {
            isPending: machinesQ.isPending,
            isError: machinesQ.isError,
            isFetching: machinesQ.isFetching,
            refetch: machinesQ.refetch,
          }
        : undefined,
    [live, machinesQ.isPending, machinesQ.isError, machinesQ.isFetching, machinesQ.refetch],
  );
  const stableTodosQuery = useMemo<QueryLike | undefined>(
    () =>
      live
        ? {
            isPending: todosQ.isPending,
            isError: todosQ.isError,
            isFetching: todosQ.isFetching,
            refetch: todosQ.refetch,
          }
        : undefined,
    [live, todosQ.isPending, todosQ.isError, todosQ.isFetching, todosQ.refetch],
  );
  const stableTasksQuery = useMemo<QueryLike | undefined>(
    () =>
      live
        ? {
            isPending: tasksQ.isPending,
            isError: tasksQ.isError,
            isFetching: tasksQ.isFetching,
            refetch: tasksQ.refetch,
          }
        : undefined,
    [live, tasksQ.isPending, tasksQ.isError, tasksQ.isFetching, tasksQ.refetch],
  );
  const searchFixture = useMemo(
    () => (live && search.open ? { ...fixture, todos, now: Date.now() } : fixture),
    [live, search.open, fixture, todos],
  );
  const homeShown =
    !showSetup &&
    projectLookup !== 'loading' &&
    projectLookup !== 'failed' &&
    !(projectLookup === 'unknown' && homeProjectId !== null);
  if (
    holdFirstRunFrame({
      setupHome,
      decision: setupDecision,
      projects: setup.projects,
      remembered: firstRunRemembered(),
      failed: setup.failed,
      skipped: setupSkipped,
    })
  ) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <FirstRunFrame />
        </div>
      </div>
    );
  }
  if (showSetup) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <Suspense fallback={<FirstRunFrame />}>
            <FirstRunSetup
              setup={setup}
              onSkip={() => {
                setFirstRunSkipped(true);
                rememberFirstRun(false);
                setSetupSkipped(true);
              }}
            />
          </Suspense>
        </div>
      </div>
    );
  }
  return (
    <div className="board-shell flex h-full overflow-hidden bg-(--surface-1)" data-route="board">
      <AppSidebar
        fixture={fixture}
        todos={todos}
        selected="board"
        searchPanel={false}
        onSearch={openSearch}
        menuTrigger={!homeShown}
      />
      <InlineHtmlKeepAliveProvider>
        <div className={`board-sheet flex-col ${SHEET_ROW}`}>
          <div className="relative flex min-h-0 min-w-0 flex-1">
            <div className="relative flex min-h-0 min-w-0 flex-1">
              {projectLookup === 'loading' ? (
                <div data-slot="sheet" className={`${SHEET} flex-col`}>
                  <SheetTitleRow />
                  <ProjectsLoading />
                </div>
              ) : projectLookup === 'failed' ? (
                <div data-slot="sheet" className={`${SHEET} flex-col`}>
                  <SheetTitleRow />
                  <ProjectsFailed
                    retrying={instanceQ.isFetching || projectsQ.isFetching}
                    onRetry={() => {
                      if (teamId === undefined) {
                        void instanceQ.refetch();
                        return;
                      }
                      void projectsQ.refetch();
                    }}
                  />
                </div>
              ) : projectLookup === 'unknown' && homeProjectId !== null ? (
                <div data-slot="sheet" className={`${SHEET} flex-col`}>
                  <SheetTitleRow />
                  <ProjectNotFound
                    unknownId={homeProjectId}
                    suggestions={suggestProjects(homeProjectId, knownProjects)}
                    projectHref={(id) => {
                      const params = withoutConversationParams(searchParams);
                      params.set('project', id);
                      params.set('chat', '1');
                      return `/app?${params.toString()}`;
                    }}
                  />
                </div>
              ) : (
                <HomeC
                  surface={chief}
                  todos={todos}
                  now={now}
                  projectId={resolvedProjectId}
                  draftProjectId={resolvedProjectId}
                  projectName={resolvedProjectName}
                  banner={homeBanner}
                  waitNotice={waitNotice}
                  machines={machines}
                  coordinatorMachineId={live ? (chiefQ.data?.agentActor?.machineId ?? null) : null}
                  defaultMachineId={
                    live ? (instanceQ.data?.instance?.defaultMachineId ?? null) : null
                  }
                  machinesQuery={stableMachinesQuery}
                  todosQuery={stableTodosQuery}
                  tasks={tasks}
                  tasksQuery={stableTasksQuery}
                  archived={archivedState}
                  channelMissing={chiefChannel?.missing === true}
                  fixtureProjects={live ? undefined : fixtureActive}
                />
              )}
              <InlineHtmlKeepAliveHost />
            </div>
          </div>
        </div>
      </InlineHtmlKeepAliveProvider>
      <SearchPanel
        open={search.open}
        fixture={searchFixture}
        query={search.query}
        onQuery={search.setQuery}
        onClose={closeSearch}
        server={live ? searchResults.data : undefined}
        serverQueryText={live ? searchResults.settledQuery : undefined}
        serverQuery={live ? searchResults : undefined}
      />
    </div>
  );
});
