import { isInfoOutput } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { PackageCheck, Search, SearchX } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { useArchivedTodos, useProjects } from '../api/hooks.js';
import { toDisplayTodo } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { Button } from '../components/ui/button.js';
import { Empty } from '../components/ui/empty.js';
import type { TodoRecord } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { prefetchWorkerSession } from '../oar/prefetch-worker.js';
import { oarSessionIdOfTodo } from '../oar/session-link.js';
import { artifactKey } from './artifact/artifact-route.js';
import { OpenFileContext } from './file-pane.js';
import { primaryPage, sizeLabel } from './made-files.js';
import {
  groupMade,
  MADE_GROUP_LABEL,
  type MadeKindGroup,
  madeGroupOf,
  matchesMadeQuery,
} from './made-groups.js';
import { MadeList, MadeRow, MadeSkeleton } from './made-list.js';
import { MadeSearch } from './made-search.js';
import { useArchivedProjectIds } from './project-archive.js';
import { joinMeta, relativeTime } from './rel-time.js';
import { isSidePanelPane, type SidePanelPane } from './side-panel-panes.js';
import { threadStatus } from './thread-copy.js';

export type WorkPane = SidePanelPane;

export const PANE_PARAM = 'pane';
export const TASKS_TAB_PARAM = 'tab';
export const TASK_PARAM = 'task';

export function paneOf(value: string | null): WorkPane | null {
  return value !== null && isSidePanelPane(value) ? value : null;
}

export function urlMemoryDetail(searchParams: URLSearchParams): boolean {
  return searchParams.get('memories') === '1' || searchParams.get('memoryId') !== null;
}

export type AdvancedRouteSync =
  | { kind: 'none'; syncUrl: false }
  | { kind: 'memory-detail'; syncUrl: boolean }
  | { kind: 'schedules'; syncUrl: boolean };

export function advancedRouteSync({
  searchParams,
  activePane,
}: {
  searchParams: URLSearchParams;
  activePane: string | null;
}): AdvancedRouteSync {
  const thread = searchParams.get('thread');
  if (thread !== null && thread.trim() !== '') {
    return { kind: 'none', syncUrl: false };
  }
  const isSchedulesTab = searchParams.get(TASKS_TAB_PARAM) === 'scheduled';
  if (urlMemoryDetail(searchParams)) {
    return {
      kind: 'memory-detail',
      syncUrl:
        activePane !== 'memory' || isSchedulesTab || searchParams.get(PANE_PARAM) !== 'memory',
    };
  }
  if (isSchedulesTab) {
    return {
      kind: 'schedules',
      syncUrl: activePane !== 'memory' || searchParams.get(PANE_PARAM) !== 'memory',
    };
  }
  return { kind: 'none', syncUrl: false };
}

type MadeTab = 'all' | 'archived';

interface WorkPanelProps {
  todos: readonly TodoRecord[];
  projectId?: string | null;
  now: number;
  onClose: () => void;
  onOpenThread: (id: string) => void;
  todosQuery?: QueryLike;
  hosted?: boolean;
  active?: boolean;
}

export function useProjectNames(): ReadonlyMap<string, string> {
  const { live, teamId } = useLiveData();
  const projectsQ = useProjects(teamId, live);
  const { search } = useLocation();
  return useMemo(() => {
    if (live) return new Map((projectsQ.data ?? []).map((p) => [p.id, p.name]));
    return new Map(Object.entries(resolveScenario(new URLSearchParams(search)).projectNames ?? {}));
  }, [live, projectsQ.data, search]);
}

const isMade = (todo: TodoRecord) =>
  madeGroupOf(todo) !== null &&
  (threadStatus(todo) === 'done' || (isInfoOutput(todo.output) && todo.phase === 'needs_input'));

export function madeTodosOf(
  todos: readonly TodoRecord[],
  archivedProjects: ReadonlySet<string>,
  archived: boolean,
): TodoRecord[] {
  return todos.filter(
    (todo) =>
      isMade(todo) &&
      (todo.archivedAt != null || archivedProjects.has(todo.projectId)) === archived,
  );
}

export function madeListOf(
  todos: readonly TodoRecord[],
  archivedProjects: ReadonlySet<string>,
  archived: boolean,
  matches: (todo: TodoRecord, group: MadeKindGroup) => boolean = () => true,
): TodoRecord[] {
  return madeTodosOf(todos, archivedProjects, archived).filter((todo) => {
    const group = madeGroupOf(todo);
    return group !== null && matches(todo, group);
  });
}

export function WorkPanel({
  todos,
  projectId = null,
  now,
  onClose,
  onOpenThread,
  todosQuery,
  hosted = false,
  active = true,
}: WorkPanelProps) {
  const { t } = useI18n();
  const title = t('成果');
  const { live: connected, teamId } = useLiveData();
  const queryClient = useQueryClient();
  const projectNames = useProjectNames();
  const { search } = useLocation();
  const fixture = resolveScenario(new URLSearchParams(search));
  const archivedProjects = useArchivedProjectIds(fixture);
  const [tab, setTab] = useState<MadeTab>('all');
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const openFile = useContext(OpenFileContext);
  const openMade = (todo: TodoRecord) => {
    const page = todo.madeKind === 'page' ? primaryPage(todo.deliverables) : undefined;
    if (page !== undefined && openFile !== undefined)
      openFile({ name: page.name, key: artifactKey(page.attachmentId, page.name) });
    else onOpenThread(todo.id);
  };
  const intentMade = (todo: TodoRecord) => {
    if (!connected) return;
    const page = todo.madeKind === 'page' ? primaryPage(todo.deliverables) : undefined;
    if (page !== undefined && openFile !== undefined) return;
    const sessionId = oarSessionIdOfTodo(todo);
    if (sessionId === null) return;
    prefetchWorkerSession(queryClient, { teamId, todoId: todo.id, sessionId });
  };
  const archivedQ = useArchivedTodos(teamId, connected && tab === 'archived');
  const archivedLive = useMemo(
    () =>
      (archivedQ.data ?? [])
        .map(toDisplayTodo)
        .filter((todo) => projectId === null || todo.projectId === projectId),
    [archivedQ.data, projectId],
  );
  const source = madeTodosOf(
    tab === 'archived' && connected ? [...todos, ...archivedLive] : todos,
    archivedProjects,
    tab === 'archived',
  );
  const showProject = projectId === null;
  const projectOf = (todo: TodoRecord) =>
    showProject ? projectNames.get(todo.projectId) : undefined;
  const made = madeListOf(source, archivedProjects, tab === 'archived', (todo, group) =>
    matchesMadeQuery(todo.title, projectOf(todo), query, t(MADE_GROUP_LABEL[group])),
  );
  const groups = groupMade(made, now);
  const activeQuery: QueryLike | undefined =
    tab === 'archived' && connected ? archivedQ : todosQuery;

  const closeSearch = () => {
    setSearching(false);
    setQuery('');
  };
  const toggleSearch = () => (searching ? closeSearch() : setSearching(true));

  const emptyView =
    source.length === 0 ? (
      tab === 'archived' ? (
        <Empty
          data-testid="made-archived-empty"
          className="flex-none items-start justify-start px-4 pt-8 text-left text-ui text-content-secondary"
        >
          {t('暂无已归档的成果')}
        </Empty>
      ) : (
        <EmptyState
          testId="made-empty"
          icon={PackageCheck}
          title={t('暂无已完成的文档')}
          className="mt-[10vh]"
        />
      )
    ) : (
      <EmptyState
        testId="made-no-match"
        icon={SearchX}
        title={t('没有匹配的成果')}
        className="mt-[10vh]"
      />
    );

  const listView = (
    <>
      {groups.map((group, index) => (
        <section
          key={group.key}
          data-testid="made-group"
          data-group={group.key}
          className={index === 0 ? 'pt-7' : 'pt-9'}
        >
          <h3 className="m-0 flex items-baseline gap-1.5 px-4 pb-1 text-ui font-normal text-foreground">
            {t(MADE_GROUP_LABEL[group.key])}
            <span data-testid="made-group-count" className="text-content-secondary tabular-nums">
              {group.items.length}
            </span>
          </h3>
          <MadeList>
            {group.items.map((todo) => (
              <MadeRow
                key={todo.id}
                todo={todo}
                fresh={now - todo.phaseAt < 10 * 60_000}
                meta={joinMeta([
                  todo.phase === 'needs_input' ? t('待你决定') : undefined,
                  todo.madeKind === 'slides'
                    ? sizeLabel(
                        todo.deliverables?.items.find((item) => item.kind === 'slides')
                          ?.sizeBytes ?? 0,
                      )
                    : undefined,
                  relativeTime(todo.phaseAt, now, t),
                  projectOf(todo),
                ])}
                onIntent={() => intentMade(todo)}
                onOpen={() => openMade(todo)}
              />
            ))}
          </MadeList>
        </section>
      ))}
    </>
  );
  const body = made.length === 0 ? emptyView : listView;
  const searchButton = (source.length > 0 || searching) && (
    <IconTooltip
      label={t('搜索成果')}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          data-testid="made-search-toggle"
          aria-pressed={searching}
          onClick={toggleSearch}
          className="text-content-secondary hover:text-foreground pointer-coarse:size-11 aria-pressed:bg-(--hover-1) aria-pressed:text-foreground"
        />
      }
    >
      <Search aria-hidden className="size-5.5" strokeWidth={1.75} />
    </IconTooltip>
  );
  const content = (
    <>
      {hosted ? (
        // The drawer scrolls as one; the tabs and search stay pinned above the groups.
        <div className="sticky top-0 z-10 flex flex-none flex-col bg-background">
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <SegmentedTabs
              value={tab}
              onChange={setTab}
              label={title}
              className="h-7 p-0.5 group-data-horizontal/tabs:h-7"
              optionHandle="h-6 px-2.5 text-foreground data-active:font-normal dark:text-foreground"
              options={[
                { value: 'all', label: t('全部'), testId: 'made-tab-all' },
                { value: 'archived', label: t('已归档'), testId: 'made-tab-archived' },
              ]}
            />
            {searchButton}
          </div>
          {searching && <MadeSearch value={query} onChange={setQuery} onClose={closeSearch} />}
        </div>
      ) : (
        <>
          <SidePanelHead closeLabel={t('关闭')} onClose={onClose}>
            <SidePanelTitle>{title}</SidePanelTitle>
            {searchButton}
          </SidePanelHead>
          {searching && <MadeSearch value={query} onChange={setQuery} onClose={closeSearch} />}
        </>
      )}
      {!hosted && (
        <div className="flex flex-none px-4">
          <SegmentedTabs
            value={tab}
            onChange={setTab}
            label={title}
            className="h-7 p-0.5 group-data-horizontal/tabs:h-7"
            optionHandle="h-6 px-2.5 text-foreground data-active:font-normal dark:text-foreground"
            options={[
              { value: 'all', label: t('全部'), testId: 'made-tab-all' },
              { value: 'archived', label: t('已归档'), testId: 'made-tab-archived' },
            ]}
          />
        </div>
      )}
      <div data-testid="made-tabs" className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-6">
        {tab === 'archived' && (
          <p
            data-testid="made-archived-note"
            className="m-0 px-4 pt-5 text-ui text-content-secondary"
          >
            {t('已归档的成果会一直保留，直到你删除它或它所在的项目。')}
          </p>
        )}
        <QueryBoundary
          query={activeQuery}
          isEmpty={made.length === 0}
          active={active}
          loadingLabel={t('正在加载成果')}
          errorTitle={t('成果未能加载')}
          skeleton={<MadeSkeleton />}
          empty={body}
        >
          {body}
        </QueryBoundary>
      </div>
    </>
  );
  if (hosted) return content;
  return (
    <SidePanel label={title} onDismiss={onClose} phoneTab>
      {content}
    </SidePanel>
  );
}
