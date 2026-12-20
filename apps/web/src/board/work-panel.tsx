import type { ArtifactListEntry } from '@cairn/shared';
import { resolveScenario } from '@fixtures/scenario.js';
import { PackageCheck, Search, SearchX } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { useArtifactList, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { Button } from '../components/ui/button.js';
import { Empty } from '../components/ui/empty.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { artifactKey, PANE_PARAM } from './artifact/artifact-route.js';

export { PANE_PARAM };

import { type FileTarget, OpenFileContext } from './file-pane.js';
import { groupMade, MADE_GROUP_LABEL, madeGroupOf, matchesMadeQuery } from './made-groups.js';
import { MadeList, MadeRow, MadeSkeleton } from './made-list.js';
import { MadeSearch } from './made-search.js';
import { joinMeta, relativeTime } from './rel-time.js';
import { isSidePanelPane, type SidePanelPane } from './side-panel-panes.js';

export type WorkPane = SidePanelPane;

export const TASKS_TAB_PARAM = 'tab';
export const TASK_PARAM = 'task';

export function paneOf(value: string | null): WorkPane | null {
  return value !== null && isSidePanelPane(value) ? value : null;
}

function urlMemoryDetail(searchParams: URLSearchParams): boolean {
  return searchParams.get('memories') === '1' || searchParams.get('memoryId') !== null;
}

const RETIRED_TRACE_PARAMS = ['trace', 'run', 'step'];

export function legacyPanelRedirect(searchParams: URLSearchParams): URLSearchParams | null {
  const thread = searchParams.get('thread');
  if (thread !== null && thread.trim() !== '') return null;
  const next = new URLSearchParams(searchParams);
  const pane = searchParams.get(PANE_PARAM);
  if (searchParams.get(TASKS_TAB_PARAM) === 'scheduled' && pane !== 'tasks') {
    next.delete(TASKS_TAB_PARAM);
    next.set(PANE_PARAM, 'tasks');
    next.set(TASKS_TAB_PARAM, 'scheduled');
    next.delete('memories');
    next.delete('memoryId');
  } else if (urlMemoryDetail(searchParams) && pane !== 'memory') {
    next.set(PANE_PARAM, 'memory');
  } else if (pane === 'trace') {
    next.set(PANE_PARAM, 'tasks');
  }
  if (searchParams.get('trace') === '1') {
    for (const key of RETIRED_TRACE_PARAMS) next.delete(key);
  }
  return next.toString() === searchParams.toString() ? null : next;
}

type MadeTab = 'all' | 'archived';

interface WorkPanelProps {
  projectId?: string | null;
  now: number;
  onClose: () => void;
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

export interface MadeEntries {
  entries: readonly ArtifactListEntry[];
  query: QueryLike | undefined;
}

export function useMadeEntries(
  projectId: string | null,
  archived: boolean,
  enabled = true,
): MadeEntries {
  const { live, teamId } = useLiveData();
  const { search } = useLocation();
  const listQ = useArtifactList(teamId, archived, live && enabled);
  const entries = useMemo(() => {
    const all = live
      ? (listQ.data ?? [])
      : (resolveScenario(new URLSearchParams(search)).artifacts ?? []).filter(
          (entry) => entry.archived === archived,
        );
    return projectId === null ? all : all.filter((entry) => entry.projectId === projectId);
  }, [live, listQ.data, search, archived, projectId]);
  return { entries, query: live ? listQ : undefined };
}

function sourceLabel(entry: ArtifactListEntry, t: TFunc): string {
  return entry.source.type === 'task' ? entry.source.title : t('Coordinator');
}

function targetOf(entry: ArtifactListEntry): FileTarget {
  return { name: entry.fileName, key: artifactKey(entry.attachmentId, entry.fileName) };
}

export function WorkPanel({
  projectId = null,
  now,
  onClose,
  hosted = false,
  active = true,
}: WorkPanelProps) {
  const { t } = useI18n();
  const title = t('成果');
  const projectNames = useProjectNames();
  const [tab, setTab] = useState<MadeTab>('all');
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const openFile = useContext(OpenFileContext);
  const { entries: source, query: activeQuery } = useMadeEntries(projectId, tab === 'archived');
  const showProject = projectId === null;
  const projectOf = (entry: ArtifactListEntry) =>
    showProject && entry.projectId !== null ? projectNames.get(entry.projectId) : undefined;
  const made = source.filter((entry) =>
    matchesMadeQuery(
      [
        entry.fileName,
        sourceLabel(entry, t),
        projectOf(entry),
        t(MADE_GROUP_LABEL[madeGroupOf(entry)]),
      ],
      query,
    ),
  );
  const groups = groupMade(made, now);
  const images = groups.flatMap((group) =>
    group.items.filter((entry) => entry.kind === 'image').map(targetOf),
  );
  const openMade = (entry: ArtifactListEntry) => {
    const target = targetOf(entry);
    const index = images.findIndex((image) => image.key === target.key);
    openFile?.(target, null, index < 0 ? undefined : { items: images, index });
  };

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
          title={t('暂无成果')}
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
            {group.items.map((entry) => (
              <MadeRow
                key={`${entry.scopeKey}/${entry.fileName}`}
                entry={entry}
                fresh={now - entry.updatedAt < 10 * 60_000}
                meta={joinMeta([
                  entry.versionCount > 1 ? t('{n} 个版本', { n: entry.versionCount }) : undefined,
                  relativeTime(entry.updatedAt, now, t),
                  sourceLabel(entry, t),
                  projectOf(entry),
                ])}
                onOpen={() => openMade(entry)}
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
