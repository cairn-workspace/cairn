import {
  type ProjectIcon,
  RUN_PROBLEM_STATUSES,
  type RunListRow,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
} from '@cairn/shared';
import { cn } from 'cn';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ScrollText,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import { useChiefThreads, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { splitProjectsByArchive } from '../board/project-archive.js';
import { useNarrow } from '../board/use-narrow.js';
import { imPlatformLabel } from '../chief/im-channel.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { TraceRowButton } from '../components/chat/trace-parts.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { SegmentedTabs } from '../components/segmented.js';
import { ProjectGlyph } from '../components/shell/sidebar-project.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { Separator } from '../components/ui/separator.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { toastError } from '../components/ui/toaster.js';
import { fixtureProjects, useFixtureArchiveEdits } from '../fixtures/project-archive-edits.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { scrollFadeClassName, useScrollFade } from '../hooks/use-scroll-fade.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { OarStreamView } from '../oar/stream-view.js';
import { mapTraceItemToDisplay, streamStatusOfTrace } from '../oar/trace-stream-adapter.js';
import { RouteDialog, RouteDialogCloseProvider } from '../overlay/route-dialog.js';
import {
  defaultItem,
  durationText,
  formatRunHeader,
  formatRunTime,
  fullText,
  groupQuietWakeRuns,
  isProblemItem,
  isWaitTool,
  ledgerItems,
  modelLabel,
  oneLine,
  placeSpans,
  scopedRunId,
  selectLedgerRuns,
  spanOf,
  stepTimeText,
  type TraceScope,
  type TriggerFilter,
  toolTarget,
  traceStats,
  traceWindow,
  withoutWakeLine,
} from './run-items.js';
import { downloadRunTrace, useRunList, useRunTrace } from './run-trace-api.js';
import { TRACE_NONE, type TraceNav } from './trace-nav.js';

const STATUS_WORDS: Record<string, string> = {
  done: '完成',
  failed: '未完成',
  stopped: '已停止',
  running: '运行中',
  quota: '额度用尽',
};

const WAKE_WORDS: Record<string, string> = {
  settle: '任务完成',
  gate: '检查',
  failed: '任务失败',
  wake: '唤醒',
};

function compactionLabel(
  item: Extract<RunTraceItem, { kind: 'compaction' }>,
  t: (key: string) => string,
): string {
  const detail = [
    item.trigger === null ? '' : item.trigger === 'auto' ? t('自动') : t('手动'),
    item.preTokens === null ? '' : item.preTokens.toLocaleString('en-US'),
  ]
    .filter((part) => part !== '')
    .join(' · ');
  return detail === '' ? t('已压缩') : `${t('已压缩')} · ${detail}`;
}

function wakeLabel(reason: string, t: (key: string) => string): string {
  const kind = WAKE_WORDS[reason];
  return kind === undefined || reason === 'wake' ? t('自动唤醒') : `${t('自动唤醒')} · ${t(kind)}`;
}

function itemVerb(item: RunTraceItem, t: TFunc): string {
  switch (item.kind) {
    case 'user':
      return item.channel === undefined
        ? t('输入')
        : t('来自{platform}', { platform: imPlatformLabel(item.channel, t) });
    case 'wake':
      return t('唤醒');
    case 'prompt':
      return t('输入');
    case 'thinking':
      return t('思考');
    case 'reply':
      return t('回复');
    case 'model':
      return t('模型');
    case 'tool':
      return t('工具');
    case 'error':
      return t('错误');
    case 'stopped':
      return t('已停止');
    case 'note':
      return t('记录');
    case 'compaction':
      return t('上下文');
    case 'step':
      return t('步骤');
  }
}

function itemTarget(item: RunTraceItem, t: TFunc): string {
  switch (item.kind) {
    case 'user':
    case 'prompt':
    case 'thinking':
    case 'reply':
    case 'error':
    case 'note':
      return oneLine(withoutWakeLine(item.text));
    case 'wake':
      return wakeLabel(item.reason, t);
    case 'model':
      return item.model === null ? t('模型') : modelLabel(item.model);
    case 'tool':
      return toolTarget(item.name, item.arguments);
    case 'stopped':
      return '';
    case 'compaction':
      return compactionLabel(item, t);
    case 'step':
      return item.stepKind;
  }
}

function useDelayed(active: boolean, ms = 200): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return shown;
}

interface ScopeEntry {
  key: string;
  threadId: string | null;
  projectId: string | null;
  name: string;
  icon: ProjectIcon | null | undefined;
  count: number;
  tasks: string[];
}

function useScopeEntries(): { general: ScopeEntry; projects: ScopeEntry[] } {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const [params] = useSearchParams();
  const fixture = resolveScenario(params);
  const edits = useFixtureArchiveEdits();
  const all = useRunList(null, false, !live || teamId !== undefined, true);
  const threads = useChiefThreads(teamId, live);
  const projects = useProjects(teamId, live, { includeArchived: true });
  const firstPage = all.data?.pages[0];
  const rows = firstPage?.runs ?? [];
  const counted = new Map(
    (firstPage?.problemCounts ?? []).map((entry) => [entry.threadId, entry.count]),
  );
  const entry = (
    projectId: string | null,
    name: string | null,
    label: string,
    icon: ProjectIcon | null | undefined,
  ): ScopeEntry => {
    const threadId = live
      ? ((threads.data ?? []).find((thread) => (thread.projectId ?? null) === projectId)?.id ??
        null)
      : projectId === null
        ? (fixture.chief?.threadId ??
          rows.find((row) => row.kind === 'coordinator' && row.source === null)?.threadId ??
          null)
        : (fixture.chiefChannels?.[projectId]?.threadId ??
          rows.find((row) => row.kind === 'coordinator' && row.source === name)?.threadId ??
          null);
    const owned = rows.filter((row) =>
      row.kind === 'task' ? name !== null && row.source === name : row.threadId === threadId,
    );
    const count = live
      ? threadId === null
        ? 0
        : (counted.get(threadId) ?? 0)
      : owned.filter((row) => RUN_PROBLEM_STATUSES.includes(row.status)).length;
    const tasks = [
      ...new Set(owned.filter((row) => row.kind === 'task').map((row) => row.firstLine)),
    ].slice(0, 3);
    return { key: projectId ?? 'general', threadId, projectId, name: label, icon, count, tasks };
  };
  const listed = live
    ? splitProjectsByArchive(projects.data ?? []).active
    : fixtureProjects(fixture, edits).filter((project) => project.archivedAt == null);
  return {
    general: entry(null, null, t('Coordinator'), null),
    projects: listed.map((project) =>
      entry(
        project.id,
        project.name,
        project.name,
        'icon' in project ? project.icon : (fixture.projectAvatars?.[project.id]?.icon ?? null),
      ),
    ),
  };
}

function ScopeIcon({ entry, className = 'size-4' }: { entry: ScopeEntry; className?: string }) {
  if (entry.projectId === null) {
    return <BrandGlyph className={cn('flex-none text-sidebar-ink', className)} />;
  }
  return <ProjectGlyph icon={entry.icon} name={entry.name} className={className} />;
}

function ScopePicker({
  scope,
  onSelectScope,
}: {
  scope: TraceScope;
  onSelectScope: ((nextScope: TraceScope, projectId: string | null) => void) | undefined;
}) {
  if (scope.kind !== 'coordinator' || onSelectScope === undefined) return null;
  return <CoordinatorScopePicker scope={scope} onSelectScope={onSelectScope} />;
}

function ScopePickerList({
  general,
  projects,
  activeKey,
  onSelectEntry,
}: {
  general: ScopeEntry;
  projects: ScopeEntry[];
  activeKey: string;
  onSelectEntry: (entry: ScopeEntry) => void;
}) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  useScrollFade(listRef, { fadeSize: 20 });

  const renderEntry = (entry: ScopeEntry) => {
    const selected = entry.key === activeKey;
    return (
      <Fragment key={entry.key}>
        <Button
          variant="ghost"
          aria-current={selected ? 'true' : undefined}
          data-rail-entry={entry.key}
          className="h-8 min-h-8 pointer-coarse:h-11 w-full justify-start gap-2 rounded-(--radius-menu-item) px-2.5 text-ui font-normal text-foreground hover:bg-menu-hover dark:hover:bg-menu-hover aria-[current=true]:bg-menu-hover aria-[current=true]:font-medium aria-[current=true]:text-foreground"
          onClick={() => onSelectEntry(entry)}
        >
          <ScopeIcon entry={entry} className={cn('size-4', selected && 'text-foreground')} />
          <span className="min-w-0 flex-1 truncate text-left">{entry.name}</span>
          {entry.count > 0 && (
            <Badge
              variant="destructive"
              aria-label={t('{n} 条出问题', { n: entry.count })}
              className="h-5 flex-none rounded-(--cds-radius-md) px-1.5 text-caption font-medium tabular-nums"
            >
              {t('异常 {n}', { n: entry.count })}
            </Badge>
          )}
          <span aria-hidden="true" className="flex size-4 flex-none items-center justify-center">
            {selected && <Check className="size-4 text-foreground" />}
          </span>
        </Button>
        {selected && entry.tasks.length > 0 && (
          <div className="my-0.5 ml-4.5 flex flex-col gap-0.5 border-l border-border py-0.5 pl-3">
            {entry.tasks.map((task) => (
              <p
                key={task}
                data-rail-task=""
                title={task}
                className="m-0 flex h-6.5 min-w-0 items-center gap-1.5 pr-2 text-caption text-content-secondary"
              >
                <span className="flex-none rounded-(--cds-radius-sm) bg-(--hover-1) px-1 py-0.5 text-caption leading-none font-medium text-content-secondary">
                  {t('任务')}
                </span>
                <span className="min-w-0 truncate">{task}</span>
              </p>
            ))}
          </div>
        )}
      </Fragment>
    );
  };

  return (
    <div
      ref={listRef}
      className={cn(
        scrollFadeClassName(),
        'flex max-h-80 flex-col gap-0.5 overflow-y-auto overscroll-contain',
      )}
    >
      <h3 className="m-0 px-2.5 pt-1.5 pb-1 text-caption font-medium text-content-secondary">
        {t('通用')}
      </h3>
      {renderEntry(general)}
      {projects.length > 0 && (
        <>
          <Separator className="mx-2 my-1.5" />
          <h3 className="m-0 px-2.5 pt-1 pb-1 text-caption font-medium text-content-secondary">
            {t('项目')}
          </h3>
          {projects.map(renderEntry)}
        </>
      )}
    </div>
  );
}

function CoordinatorScopePicker({
  scope,
  onSelectScope,
}: {
  scope: Extract<TraceScope, { kind: 'coordinator' }>;
  onSelectScope: (nextScope: TraceScope, projectId: string | null) => void;
}) {
  const { t } = useI18n();
  const { general, projects } = useScopeEntries();
  const [open, setOpen] = useState(false);
  // A project channel is the narrower claim on a thread, so it is matched before 通用: a fixture's home thread can also
  // be a project's channel, and the scope must name the project.
  const active =
    [...projects, general].find(
      (entry) => scope.threadId !== null && entry.threadId === scope.threadId,
    ) ?? general;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="secondary"
            size="sm"
            data-testid="run-trace-scope"
            aria-label={t('切换对话范围')}
            className="h-7 min-w-0 max-w-full shrink gap-1.5 rounded-(--radius-control) px-2 text-ui font-normal text-foreground hover:bg-menu-hover aria-expanded:bg-menu-hover"
          />
        }
      >
        <ScopeIcon entry={active} className="size-3.5" />
        <span className="truncate">{active.name}</span>
        {active.count > 0 && (
          <Badge
            variant="destructive"
            className="h-5 flex-none rounded-(--cds-radius-md) px-1.5 text-caption font-medium tabular-nums"
          >
            {t('异常 {n}', { n: active.count })}
          </Badge>
        )}
        <ChevronDown
          aria-hidden="true"
          className="size-4 flex-none text-content-secondary transition-transform duration-150 group-aria-expanded/button:rotate-180"
        />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="w-72 max-w-(--available-width) gap-0 p-(--menu-pad)"
        data-testid="run-trace-rail"
      >
        <ScopePickerList
          general={general}
          projects={projects}
          activeKey={active.key}
          onSelectEntry={(entry) => {
            setOpen(false);
            onSelectScope({ kind: 'coordinator', threadId: entry.threadId }, entry.projectId);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function KindBadge({ item }: { item: RunTraceItem }) {
  const { t } = useI18n();
  return (
    <Badge
      variant={isProblemItem(item) ? 'destructive' : 'secondary'}
      data-kind-badge={isProblemItem(item) ? 'problem' : item.kind}
      className="h-5 min-w-9 rounded-sm px-1.5 font-normal"
    >
      {itemVerb(item, t)}
    </Badge>
  );
}

function itemText(item: RunTraceItem, t: TFunc): string {
  if (item.kind === 'tool') {
    const marker = isWaitTool(item) ? `${t('等你回答')} · ` : item.isError ? `${t('报错')} · ` : '';
    const result = oneLine(item.result).slice(0, 120);
    return `${toolTarget(item.name, item.arguments)} → ${marker}${result === '' ? t('没有输出') : result}`;
  }
  if (item.kind === 'user' || item.kind === 'prompt') return oneLine(withoutWakeLine(item.text));
  return itemTarget(item, t);
}

function itemTrailing(item: RunTraceItem, t: TFunc): string | undefined {
  const span = spanOf(item);
  const time = span.end > span.start ? durationText(span.end - span.start) : '';
  const tokens =
    item.kind === 'model' && item.usage !== null
      ? t('{n} tokens', { n: item.usage.input + item.usage.output })
      : '';
  const text = [time, tokens].filter((part) => part !== '').join(' · ');
  return text === '' ? undefined : text;
}

function matches(item: RunTraceItem, needle: string, t: TFunc): boolean {
  if (needle === '') return true;
  const raw =
    item.kind === 'tool'
      ? `${item.name} ${fullText(item.arguments)} ${fullText(item.result)}`
      : itemText(item, t);
  return raw.toLocaleLowerCase().includes(needle);
}

function DurationStrip({
  items,
  selectedId,
  needle,
  onSelect,
}: {
  items: readonly RunTraceItem[];
  selectedId: string | null;
  needle: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  if (items.length <= 1) return null;
  const total = traceWindow(items);
  const placed = placeSpans(items, total > 0);
  const byId = new Map(items.map((item) => [item.id, item]));
  return (
    <div className="flex flex-col gap-1" data-testid="run-trace-overview">
      <div className="flex h-2.5 w-full items-stretch gap-0.5 overflow-hidden rounded-sm bg-(--hover-1)">
        {placed.map(({ span, width }) => {
          const item = byId.get(span.id);
          if (item === undefined) return null;
          const problem = isProblemItem(item);
          const weight = Math.max(0.06, width);
          return (
            <Button
              key={span.id}
              variant="ghost"
              data-overview-item={span.id}
              aria-label={`${itemVerb(item, t)} ${itemText(item, t)}`}
              aria-current={selectedId === span.id ? 'true' : undefined}
              onClick={() => onSelect(span.id)}
              style={{ flex: `${weight} 1 0%` }}
              className={cn(
                'h-full min-w-0 cursor-pointer rounded-xs p-0 shadow-none hover:opacity-80 aria-[current=true]:outline-2 aria-[current=true]:outline-foreground aria-[current=true]:-outline-offset-1',
                problem
                  ? 'bg-destructive hover:bg-destructive'
                  : item.kind === 'tool'
                    ? 'bg-content-secondary hover:bg-content-secondary'
                    : 'bg-content-secondary/70 hover:bg-content-secondary/70',
                !matches(item, needle, t) && 'opacity-25',
              )}
            />
          );
        })}
      </div>
    </div>
  );
}

function StepText({ item }: { item: RunTraceItem }) {
  const { t } = useI18n();
  if (item.kind === 'tool') {
    const target = toolTarget(item.name, item.arguments);
    const argSummary = target.startsWith(`${item.name} `) ? target.slice(item.name.length + 1) : '';
    return (
      <span className="font-mono text-code font-normal">
        <span className="text-foreground">{item.name}</span>
        {argSummary !== '' && <span className="text-content-secondary"> {argSummary}</span>}
        {isWaitTool(item) && (
          <span className="font-sans text-content-secondary"> · {t('等你回答')}</span>
        )}
        {item.isError && <span className="font-sans text-destructive"> · {t('报错')}</span>}
      </span>
    );
  }
  const quiet = item.kind === 'thinking' || item.kind === 'model';
  return (
    <span className={cn('font-normal', quiet ? 'text-content-secondary' : 'text-foreground')}>
      {itemText(item, t)}
    </span>
  );
}

type InspectorTab = 'summary' | 'args' | 'result' | 'raw' | 'timing';

function tabsFor(item: RunTraceItem): InspectorTab[] {
  if (item.kind === 'tool') return ['summary', 'args', 'result', 'timing'];
  if (item.kind === 'model') return ['summary', 'timing'];
  if ('text' in item) return ['summary', 'raw'];
  return ['summary'];
}

const TAB_WORDS: Record<InspectorTab, string> = {
  summary: '概要',
  args: '参数',
  result: '结果',
  raw: '原文',
  timing: '时间',
};

function Block({
  label,
  value,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  tone?: 'neutral' | 'error';
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3
        className={cn(
          'm-0 text-ui font-normal',
          tone === 'error' ? 'text-destructive' : 'text-content-secondary',
        )}
      >
        {label}
      </h3>
      <pre
        translate="no"
        className={cn(
          'm-0 max-h-60 overflow-auto p-2.5 font-mono text-code whitespace-pre-wrap [overflow-wrap:anywhere]',
          tone === 'error'
            ? 'rounded-md border border-destructive/25 bg-destructive/5 text-destructive'
            : 'rounded-md bg-card text-content-secondary shadow-(--edge-ring)',
        )}
      >
        {value}
      </pre>
    </div>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui">
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-content-secondary">{label}</dt>
          <dd className="m-0 min-w-0 break-words text-foreground tabular-nums">{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function usageText(usage: RunUsage, t: TFunc): string {
  return t('输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheWrite}', {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
  });
}

function Inspector({
  item,
  items,
  trace,
  locale,
  onSelect,
}: {
  item: RunTraceItem;
  items: readonly RunTraceItem[];
  trace: RunTrace;
  locale: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  const tabs = tabsFor(item);
  const [picked, setPicked] = useState<InspectorTab>('summary');
  const tab = tabs.includes(picked) ? picked : 'summary';
  const span = spanOf(item);
  const took = span.end > span.start ? durationText(span.end - span.start) : null;
  const index = items.findIndex((candidate) => candidate.id === item.id);
  const parent =
    item.kind === 'tool'
      ? (items.find((candidate) => candidate.id === item.parentId) ??
        items.slice(0, index).findLast((candidate) => candidate.kind === 'model'))
      : undefined;
  const problem = isProblemItem(item);
  const state = problem
    ? t('报错')
    : isWaitTool(item)
      ? t('等你回答')
      : item.kind === 'tool' && item.endedAt === null
        ? t('没有结束')
        : t('完成');
  const summary: [string, ReactNode][] = [];
  if (parent !== undefined)
    summary.push([
      t('属于'),
      <Button
        key="parent"
        variant="link"
        className="h-auto p-0 text-ui"
        onClick={() => onSelect(parent.id)}
      >
        {`${itemVerb(parent, t)} ${itemTarget(parent, t)}`}
      </Button>,
    ]);
  if (item.kind === 'model') {
    if (item.model !== null) summary.push([t('模型'), item.model]);
    summary.push([t('用量'), item.usage === null ? t('未记录') : usageText(item.usage, t)]);
    if (item.usage !== null && span.end > span.start)
      summary.push([
        t('吞吐'),
        `${Math.round(item.usage.output / ((span.end - span.start) / 1000))} tok/s`,
      ]);
  }
  if (item.kind === 'wake') summary.push([t('原因'), wakeLabel(item.reason, t)]);
  const raw = 'text' in item ? withoutWakeLine(item.text) : '';
  return (
    <div className="flex flex-col gap-3">
      {tabs.length > 1 && (
        <SegmentedTabs
          quiet
          value={tab}
          onChange={setPicked}
          label={t('步骤详情')}
          options={tabs.map((value) => ({ value, label: t(TAB_WORDS[value]) }))}
        />
      )}
      {tab === 'summary' && (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui text-content-secondary tabular-nums">
            <span className={cn(problem ? 'font-medium text-destructive' : 'text-foreground')}>
              {state}
            </span>
            {took !== null && (
              <>
                <span>·</span>
                <span className="text-content-secondary">{took}</span>
              </>
            )}
            <span>·</span>
            <span>{formatRunHeader(span.start, locale)}</span>
          </div>
          {summary.length > 0 && <Facts rows={summary} />}
          {item.kind === 'error' && (
            <p className="m-0 rounded-md bg-card px-3 py-2 text-ui text-foreground shadow-(--edge-ring)">
              {t('再发一条消息，Coordinator 会接着这一轮继续。')}
            </p>
          )}
          {item.kind === 'tool' && item.isError && (
            <Block label={t('错误')} value={fullText(item.result) || t('没有输出')} tone="error" />
          )}
          {item.kind === 'tool' && <Block label={t('参数')} value={fullText(item.arguments)} />}
          {item.kind === 'tool' && !item.isError && (
            <Block label={t('结果')} value={fullText(item.result) || t('没有输出')} />
          )}
          {item.kind === 'tool' && item.truncated && (
            <p className="m-0 text-ui text-content-secondary">
              {t('内容过大，已省略，导出 JSON 查看完整记录')}
            </p>
          )}
          {raw !== '' && (
            <Block
              label={item.kind === 'reply' ? t('输出') : t('内容')}
              value={oneLine(raw).slice(0, 400)}
            />
          )}
        </>
      )}
      {tab === 'args' && item.kind === 'tool' && (
        <Block label={t('参数')} value={fullText(item.arguments) || '{}'} />
      )}
      {tab === 'result' && item.kind === 'tool' && (
        <Block
          label={item.isError ? t('错误') : t('结果')}
          value={fullText(item.result) || t('没有输出')}
          tone={item.isError ? 'error' : 'neutral'}
        />
      )}
      {tab === 'raw' && <Block label={t('原文')} value={raw} />}
      {tab === 'timing' && (
        <Facts
          rows={[
            [t('开始'), stepTimeText(span.start, locale)],
            [t('用时'), took ?? t('未记录')],
            ...(took !== null && trace.finishedAt !== null && trace.finishedAt > trace.startedAt
              ? ([
                  [
                    t('占本轮'),
                    `${Math.round(((span.end - span.start) / (trace.finishedAt - trace.startedAt)) * 100)}%`,
                  ],
                ] as [string, ReactNode][])
              : []),
            [t('时间来源'), took === null ? t('只记录了开始时间') : t('记录的开始和结束')],
          ]}
        />
      )}
    </div>
  );
}

function TurnFacts({ trace, items }: { trace: RunTrace; items: readonly RunTraceItem[] }) {
  const { t } = useI18n();
  const stats = traceStats(trace, items);
  const modelsText = [...new Set(trace.models.map(modelLabel))].join(' · ');
  const cache = stats.cacheHit === null ? '' : ` · ${t('缓存命中 {n}%', { n: stats.cacheHit })}`;
  const contextPeak = items.reduce(
    (peak, item) =>
      item.kind === 'compaction' && item.preTokens !== null ? Math.max(peak, item.preTokens) : peak,
    0,
  );
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui text-content-secondary tabular-nums"
      data-testid="run-trace-stats"
    >
      {modelsText !== '' && <span className="min-w-0 break-all">{modelsText}</span>}
      {modelsText !== '' && <span className="text-content-secondary">·</span>}
      <span>
        {t('本轮 {steps} 步 · {tools} 次工具', { steps: stats.steps, tools: stats.tools })}
      </span>
      {trace.finishedAt !== null && trace.finishedAt > trace.startedAt && (
        <>
          <span className="text-content-secondary">·</span>
          <span>{durationText(trace.finishedAt - trace.startedAt)}</span>
        </>
      )}
      {stats.tokens > 0 && (
        <>
          <span className="text-content-secondary">·</span>
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="-mx-1.5 h-6 px-1.5 text-ui font-normal text-content-secondary tabular-nums"
                />
              }
            >
              {t('{n} tokens', { n: stats.tokens })}
              {cache}
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64">
              <Facts
                rows={[
                  [t('模型时间'), durationText(stats.modelMs)],
                  [t('工具时间'), durationText(stats.toolMs)],
                  [
                    t('吞吐'),
                    stats.tokensPerSecond === null ? t('未记录') : `${stats.tokensPerSecond} tok/s`,
                  ],
                  ...(contextPeak > 0
                    ? ([[t('峰值上下文'), contextPeak.toLocaleString('en-US')]] as [
                        string,
                        ReactNode,
                      ][])
                    : []),
                  [t('未缓存输入'), String(stats.usage.input)],
                  [t('缓存读'), String(stats.usage.cacheRead)],
                  [t('缓存写'), String(stats.usage.cacheWrite)],
                  [t('输出'), String(stats.usage.output)],
                ]}
              />
            </PopoverContent>
          </Popover>
        </>
      )}
    </div>
  );
}

/** The prompt/system metadata layer: recorded prompt hash, tool surface and truncation count. */
function PromptMeta({ trace }: { trace: RunTrace }) {
  const { t } = useI18n();
  const meta = trace.promptMeta;
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  if (meta === undefined) return null;
  const rows: [string, ReactNode][] = [];
  if (meta.promptSha256 !== null)
    rows.push([
      t('提示词哈希'),
      <span title={meta.promptSha256}>{truncateMiddle(meta.promptSha256, 16)}</span>,
    ]);
  rows.push([t('工具调用'), meta.toolCount.toLocaleString('en-US')]);
  if (meta.toolNames.length > 0) rows.push([t('工具'), meta.toolNames.join(' · ')]);
  if (meta.truncatedItemCount > 0)
    rows.push([t('截断记录'), meta.truncatedItemCount.toLocaleString('en-US')]);
  return (
    <div className="flex flex-col">
      <Button
        variant="ghost"
        aria-expanded={open}
        aria-controls={detailsId}
        data-testid="run-trace-prompt-meta"
        className="h-7 min-h-7 w-full justify-start gap-1.5 rounded-md px-2 text-ui font-normal text-content-secondary hover:bg-(--hover-1) hover:text-foreground"
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRight
          aria-hidden="true"
          className={cn('size-3.5 flex-none transition-transform', open && 'rotate-90')}
        />
        <span>{t('提示词元数据')}</span>
      </Button>
      {open && (
        <div id={detailsId} className="px-2 pb-1">
          <Facts rows={rows} />
        </div>
      )}
    </div>
  );
}

export function RunTraceExportButton({ trace }: { trace: RunTrace | null }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  if (trace === null) return null;
  return (
    <IconTooltip
      label={t('导出 JSON')}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('导出 JSON')}
          data-testid="run-trace-export"
          className="text-content-secondary hover:text-foreground"
          onClick={() =>
            void downloadRunTrace(live ? teamId : undefined, trace).catch((error) =>
              toastError(t('下载失败，请重试。'), error),
            )
          }
        />
      }
    >
      <Download />
    </IconTooltip>
  );
}

export function RunTraceView({
  scope: propScope,
  runId: propRunId,
  stepId: propStepId,
  onSelect,
  onOpenConversation: _onOpenConversation,
  onLoadedTrace,
  scopeInHeader = false,
  compact = false,
}: {
  scope: TraceScope;
  runId: string | null;
  stepId: string | null;
  onSelect: (runId: string | null, stepId: string | null) => void;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
  onLoadedTrace?: ((trace: RunTrace | null) => void) | undefined;
  scopeInHeader?: boolean;
  compact?: boolean;
}) {
  const { t, locale } = useI18n();
  const narrow = useNarrow() || compact;
  const [localScopeOverride, setLocalScopeOverride] = useState<TraceScope | null>(null);
  const [localRunOverride, setLocalRunOverride] = useState<string | null | undefined>(undefined);
  const [localStepOverride, setLocalStepOverride] = useState<string | null | undefined>(undefined);
  const propScopeKey =
    propScope.kind === 'coordinator' ? `c:${propScope.threadId ?? ''}` : `t:${propScope.todoId}`;
  useEffect(() => {
    setLocalScopeOverride(null);
    setLocalRunOverride(undefined);
    setLocalStepOverride(undefined);
  }, [propScopeKey]);
  const scope = localScopeOverride ?? propScope;
  const runId = localRunOverride !== undefined ? localRunOverride : propRunId;
  const stepId = localStepOverride !== undefined ? localStepOverride : propStepId;
  const [trigger, setTrigger] = useState<TriggerFilter>('all');
  const [problems, setProblems] = useState(false);
  const [search, setSearch] = useState('');
  const [detailMode, setDetailMode] = useState<'trace' | 'stream'>('trace');
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [inspecting, setInspecting] = useState(runId !== null && runId !== TRACE_NONE);
  const problemsId = useId();
  const list = useRunList(scope, false, true);
  const rows: RunListRow[] = list.data?.pages.flatMap((page) => page.runs) ?? [];
  const selectedId = scopedRunId(rows, scope, runId);
  const turns = selectLedgerRuns(rows, scope, 'all', false, '');
  const ledger = selectLedgerRuns(rows, scope, trigger, problems, '');
  const latest = ledger[0]?.id ?? null;
  const activeId = selectedId ?? (runId === null ? latest : runId === TRACE_NONE ? null : runId);
  const detail = useRunTrace(activeId);
  // The fetched trace must be the requested run; its kind may differ from the
  // scope when the link points at an OAR session or another task's record.
  const trace = detail.data !== undefined && detail.data.id === activeId ? detail.data : null;

  useLayoutEffect(() => {
    onLoadedTrace?.(trace);
  }, [onLoadedTrace, trace]);

  const scopeKey = scope.kind === 'coordinator' ? `c:${scope.threadId ?? ''}` : `t:${scope.todoId}`;
  useEffect(() => {
    setInspecting(runId !== null && runId !== TRACE_NONE);
  }, [runId, scopeKey]);

  const items = useMemo(() => (trace === null ? [] : ledgerItems(trace)), [trace]);
  const selected = items.find((item) => item.id === stepId) ?? defaultItem(items);
  const needle = search.trim().toLocaleLowerCase();
  const loadingList = useDelayed(list.isLoading);
  const ledgerRef = useRef<HTMLElement | null>(null);
  const scrolledRef = useRef<string | null>(null);
  const stepsRef = useRef<HTMLDivElement | null>(null);
  const scrolledStepRef = useRef<string | null>(null);
  const loadedRun = trace?.id ?? null;

  useEffect(() => {
    if (activeId === null || scrolledRef.current === activeId || loadedRun !== activeId) return;
    const row = ledgerRef.current?.querySelector(`[data-run-row="${activeId}"]`);
    if (row == null) return;
    scrolledRef.current = activeId;
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [activeId, loadedRun]);

  useEffect(() => {
    if (selected === undefined || loadedRun === null) return;
    const key = `${loadedRun}:${selected.id}`;
    if (scrolledStepRef.current === key) return;
    const row = stepsRef.current?.querySelector(`[data-run-item="${selected.id}"]`);
    if (row == null) return;
    scrolledStepRef.current = key;
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [selected, loadedRun]);

  const selectRun = (id: string) => {
    setInspecting(true);
    if (localScopeOverride !== null) {
      setLocalRunOverride(id);
      setLocalStepOverride(null);
    } else {
      onSelect(id, null);
    }
  };

  const selectStep = (id: string) => {
    if (activeId !== null) {
      if (localScopeOverride !== null) {
        setLocalRunOverride(activeId);
        setLocalStepOverride(id);
      } else {
        onSelect(activeId, id);
      }
    }
    setInspecting(true);
  };

  const turnOf = (id: string) => {
    if (list.hasNextPage) return null;
    const index = turns.findIndex((row) => row.id === id);
    return index === -1 ? null : turns.length - index;
  };

  const searching = needle !== '';
  const visibleRuns = ledger.filter(
    (row) =>
      !searching || row.id === activeId || row.firstLine.toLocaleLowerCase().includes(needle),
  );
  const groupedEntries = useMemo(
    () =>
      searching || problems || trigger === 'sent'
        ? visibleRuns.map((row) => ({ kind: 'run' as const, row }))
        : groupQuietWakeRuns(visibleRuns, activeId),
    [searching, problems, trigger, visibleRuns, activeId],
  );

  const visibleSteps = items.filter((item) => matches(item, needle, t));

  const renderRunRow = (row: RunListRow) => {
    const open = row.id === activeId;
    const isProblem = RUN_PROBLEM_STATUSES.includes(row.status);
    const first = row.firstLine === '' ? t('自动唤醒') : row.firstLine;
    const turnNumber = turnOf(row.id);
    const metaParts = [
      formatRunTime(row.at, locale),
      row.quiet === true ? t('无更新') : '',
      row.durationMs === null ? '' : durationText(row.durationMs),
      row.toolCount > 0 ? t('{n} 次工具', { n: row.toolCount }) : '',
    ].filter((part) => part !== '');
    return (
      <li key={row.id} data-run-row={row.id} className="min-w-0">
        <Button
          variant="ghost"
          aria-current={open ? 'true' : undefined}
          data-trace-state={row.status === 'running' ? 'running' : isProblem ? 'failed' : 'done'}
          className="flex h-auto min-h-12 w-full flex-col items-stretch gap-0.5 rounded-md px-2.5 py-2 text-left text-ui font-normal text-content-secondary aria-[current=true]:bg-(--hover-1) aria-[current=true]:text-foreground"
          onClick={() => selectRun(row.id)}
        >
          <div className="flex min-w-0 items-center gap-2">
            {turnNumber !== null && (
              <span className="flex-none text-ui text-content-secondary tabular-nums">
                {t('第 {n} 轮', { n: turnNumber })}
              </span>
            )}
            {row.status === 'running' ? (
              <span className="size-4 flex-none rounded-full border border-content-secondary" />
            ) : isProblem ? (
              <X
                aria-label={t(STATUS_WORDS[row.status] ?? '')}
                className="size-4 flex-none text-destructive"
              />
            ) : (
              <Check aria-hidden="true" className="size-4 flex-none text-content-secondary" />
            )}
            <span
              className={cn(
                'min-w-0 flex-1 truncate',
                isProblem && 'font-medium text-foreground',
                row.status === 'running' && 'shimmer motion-reduce:shimmer-none',
              )}
            >
              {first}
            </span>
            {isProblem && (
              <Badge variant="destructive" className="h-5 flex-none rounded-sm px-1.5 font-normal">
                {t(STATUS_WORDS[row.status] ?? '报错')}
              </Badge>
            )}
          </div>
          <div className="pl-5 text-ui text-content-secondary tabular-nums">
            {metaParts.join(' · ')}
          </div>
        </Button>
      </li>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="run-trace-view">
      {(!narrow || !inspecting) && (
        <section
          ref={ledgerRef}
          className={cn(
            'flex min-h-0 min-w-0 flex-col',
            narrow ? 'flex-1' : 'w-96 flex-none border-r border-border',
          )}
          aria-label={t('轨迹')}
        >
          <div className="flex flex-none flex-col gap-2 border-b border-border px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {!scopeInHeader && (
                <ScopePicker
                  scope={scope}
                  onSelectScope={(nextScope) => {
                    setLocalScopeOverride(nextScope);
                    setLocalRunOverride(null);
                    setLocalStepOverride(null);
                    setInspecting(false);
                  }}
                />
              )}
              <SegmentedTabs
                quiet
                value={trigger}
                onChange={setTrigger}
                label={t('筛选轨迹')}
                options={[
                  { value: 'all', label: t('全部'), testId: 'trace-filter-all' },
                  { value: 'sent', label: t('你发的'), testId: 'trace-filter-sent' },
                  { value: 'wake', label: t('自动唤醒'), testId: 'trace-filter-wake' },
                ]}
              />
              {onLoadedTrace === undefined && <RunTraceExportButton trace={trace} />}
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('在这个对话里搜索')}
                aria-label={t('搜索轨迹')}
                className="h-8 min-w-0 flex-1"
              />
              <label
                htmlFor={problemsId}
                className="flex flex-none items-center gap-1.5 text-ui text-content-secondary"
              >
                <ToggleSwitch
                  id={problemsId}
                  checked={problems}
                  onCheckedChange={setProblems}
                  data-testid="trace-filter-problems"
                />
                {t('仅异常')}
              </label>
            </div>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-auto">
            {loadingList && (
              <div className="flex flex-col gap-2 p-3" aria-busy="true">
                <span role="status" className="sr-only">
                  {t('正在加载轨迹…')}
                </span>
                {[0, 1, 2].map((n) => (
                  <Skeleton key={n} className="h-11" />
                ))}
              </div>
            )}
            {list.isError && !list.isLoading && (
              <EmptyState
                testId="run-trace-error"
                icon={TriangleAlert}
                title={t('未能加载轨迹')}
                action={{
                  label: t('重试'),
                  onClick: () => void list.refetch(),
                  disabled: list.isFetching,
                }}
              />
            )}
            {!loadingList &&
              !list.isPending &&
              !list.isError &&
              visibleRuns.length === 0 &&
              !list.hasNextPage && (
                <EmptyState
                  testId="run-trace-empty"
                  icon={ScrollText}
                  title={
                    searching || trigger !== 'all' || problems
                      ? t('没有符合条件的记录')
                      : t('暂无轨迹')
                  }
                />
              )}
            {!loadingList && !list.isError && groupedEntries.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-0.5 p-1.5">
                {groupedEntries.map((entry) => {
                  if (entry.kind === 'run') return renderRunRow(entry.row);
                  const expanded = expandedGroups.has(entry.id);
                  const toggle = () =>
                    setExpandedGroups((prev) => {
                      const next = new Set(prev);
                      if (next.has(entry.id)) next.delete(entry.id);
                      else next.add(entry.id);
                      return next;
                    });
                  return (
                    <Fragment key={entry.id}>
                      <li className="min-w-0">
                        <Button
                          variant="ghost"
                          data-testid="wake-fold-row"
                          aria-expanded={expanded}
                          className="h-9 min-h-9 w-full justify-start gap-2 rounded-md px-2.5 text-ui font-normal text-content-secondary hover:bg-(--hover-1) hover:text-foreground"
                          onClick={toggle}
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className={cn(
                              'size-4 flex-none transition-transform',
                              expanded && 'rotate-90',
                            )}
                          />
                          <span className="truncate">
                            {t('已折叠 {n} 次无更新自动唤醒 · {start} – {end}', {
                              n: entry.rows.length,
                              start: formatRunTime(entry.startAt, locale),
                              end: formatRunTime(entry.endAt, locale),
                            })}
                          </span>
                        </Button>
                      </li>
                      {expanded && entry.rows.map(renderRunRow)}
                    </Fragment>
                  );
                })}
              </ul>
            )}
            {list.hasNextPage && (
              <Button
                variant="ghost"
                className="m-2"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t('加载更多')}
              </Button>
            )}
          </div>
        </section>
      )}
      {(narrow
        ? inspecting
        : trace !== null ||
          detail.isLoading ||
          detail.isError ||
          (activeId !== null && !list.isLoading)) && (
        <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t('步骤详情')}>
          {narrow && (
            <div className="flex flex-none items-center gap-2 border-b border-border px-3 py-2">
              <Button
                variant="ghost"
                size="sm"
                className="-ml-1"
                onClick={() => setInspecting(false)}
              >
                {t('返回轨迹')}
              </Button>
              <span className="flex-1" />
              {onLoadedTrace === undefined && <RunTraceExportButton trace={trace} />}
            </div>
          )}
          {trace === null && detail.isLoading && (
            <div className="flex flex-col gap-2 p-5">
              <Skeleton className="h-5 w-48" />
              <Skeleton className="h-4 w-72" />
              <Skeleton className="h-24" />
            </div>
          )}
          {trace === null && detail.isError && (
            <EmptyState
              icon={TriangleAlert}
              title={t('未能加载，重试')}
              action={{ label: t('重试'), onClick: () => void detail.refetch() }}
            />
          )}
          {trace === null && !detail.isLoading && !detail.isError && (
            <EmptyState icon={ScrollText} title={t('找不到这条运行记录')} />
          )}
          {trace !== null && (
            <>
              <div className="flex flex-none flex-col gap-2 border-b border-border px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <h2 className="m-0 min-w-0 flex-1 truncate text-ui font-medium text-foreground">
                    {(() => {
                      const turn = activeId === null ? null : turnOf(activeId);
                      const title = trace.title === '' ? t('自动唤醒') : trace.title;
                      return turn === null ? title : `${t('第 {n} 轮', { n: turn })} · ${title}`;
                    })()}
                  </h2>
                  <div data-testid="run-trace-mode" className="flex-none">
                    <SegmentedTabs
                      value={detailMode}
                      onChange={(next) => setDetailMode(next === 'stream' ? 'stream' : 'trace')}
                      options={[
                        { value: 'trace', label: t('轨迹'), testId: 'run-trace-mode-trace' },
                        { value: 'stream', label: t('对话流'), testId: 'run-trace-mode-stream' },
                      ]}
                    />
                  </div>
                  <Badge
                    variant={
                      (RUN_PROBLEM_STATUSES as readonly string[]).includes(trace.status)
                        ? 'destructive'
                        : 'secondary'
                    }
                    className="h-5 flex-none rounded-sm px-1.5 font-normal"
                  >
                    {t(STATUS_WORDS[trace.status] ?? '完成')}
                  </Badge>
                  <span className="flex-none text-ui text-content-secondary tabular-nums">
                    {formatRunHeader(trace.startedAt, locale)}
                  </span>
                </div>
                <TurnFacts trace={trace} items={items} />
                <PromptMeta trace={trace} />
                <DurationStrip
                  items={items}
                  selectedId={selected?.id ?? null}
                  needle={needle}
                  onSelect={(id) => {
                    setDetailMode('trace');
                    selectStep(id);
                  }}
                />
              </div>
              {detailMode === 'stream' ? (
                <div
                  className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-3.5"
                  data-testid="run-trace-stream"
                >
                  <OarStreamView
                    items={items.map((item, idx) => mapTraceItemToDisplay(item, trace.id, idx + 1))}
                    displayMode={trace.kind === 'coordinator' ? 'coordinator' : 'worker'}
                    streamStatus={streamStatusOfTrace(trace.status)}
                  />
                </div>
              ) : (
                <>
                  <div
                    ref={stepsRef}
                    className="flex max-h-56 flex-none flex-col gap-0.5 overflow-y-auto border-b border-border px-3 py-2"
                    data-testid="run-trace-steps"
                  >
                    {visibleSteps.map((item) => (
                      <div key={item.id} data-run-item={item.id}>
                        <TraceRowButton
                          compact
                          verb={<KindBadge item={item} />}
                          target={<StepText item={item} />}
                          onClick={() => selectStep(item.id)}
                          aria-current={selected?.id === item.id ? 'true' : undefined}
                          className="relative h-8 min-h-8 gap-2 rounded-md shadow-none aria-[current=true]:bg-(--hover-1) aria-[current=true]:text-foreground"
                          trailing={itemTrailing(item, t)}
                        />
                      </div>
                    ))}
                  </div>
                  <div
                    className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-3.5"
                    data-testid="run-trace-inspector"
                  >
                    {selected !== undefined && (
                      <>
                        <div className="flex items-center gap-2">
                          <KindBadge item={selected} />
                          <h3 className="m-0 min-w-0 flex-1 truncate text-ui font-medium text-foreground tabular-nums">
                            {(() => {
                              const step = items.findIndex((item) => item.id === selected.id) + 1;
                              const turn = activeId === null ? null : turnOf(activeId);
                              return turn === null
                                ? t('第 {step} 步', { step })
                                : t('第 {turn} 轮 · 第 {step} 步', { turn, step });
                            })()}
                          </h3>
                        </div>
                        <Inspector
                          key={selected.id}
                          item={selected}
                          items={items}
                          trace={trace}
                          locale={locale}
                          onSelect={selectStep}
                        />
                      </>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

export function RunTraceDialog({
  scope: propScope,
  nav,
  onOpenConversation,
}: {
  scope: TraceScope;
  nav: TraceNav;
  onOpenConversation?: ((projectId: string | null) => void) | undefined;
}) {
  const { t } = useI18n();
  const [activeTrace, setActiveTrace] = useState<RunTrace | null>(null);
  const [dialogScopeOverride, setDialogScopeOverride] = useState<TraceScope | null>(null);
  const [dialogRunOverride, setDialogRunOverride] = useState<string | null | undefined>(undefined);
  const [dialogStepOverride, setDialogStepOverride] = useState<string | null | undefined>(
    undefined,
  );
  const propScopeKey =
    propScope.kind === 'coordinator' ? `c:${propScope.threadId ?? ''}` : `t:${propScope.todoId}`;
  useEffect(() => {
    setDialogScopeOverride(null);
    setDialogRunOverride(undefined);
    setDialogStepOverride(undefined);
  }, [propScopeKey]);
  const effectiveScope = dialogScopeOverride ?? propScope;
  const effectiveRunId = dialogRunOverride !== undefined ? dialogRunOverride : nav.runId;
  const effectiveStepId = dialogStepOverride !== undefined ? dialogStepOverride : nav.stepId;
  return (
    <RouteDialogCloseProvider value={nav.close}>
      <RouteDialog
        title={t('运行记录')}
        titleExtra={
          <ScopePicker
            scope={effectiveScope}
            onSelectScope={(nextScope) => {
              setDialogScopeOverride(nextScope);
              setDialogRunOverride(null);
              setDialogStepOverride(null);
            }}
          />
        }
        size="page"
        actions={<RunTraceExportButton trace={activeTrace} />}
        bleed
        lightDismiss
      >
        <div className="flex h-full min-h-0">
          <RunTraceView
            scope={effectiveScope}
            runId={effectiveRunId}
            stepId={effectiveStepId}
            onSelect={(nextRun, nextStep) => {
              if (dialogScopeOverride !== null) {
                setDialogRunOverride(nextRun);
                setDialogStepOverride(nextStep);
              } else {
                nav.select(nextRun, nextStep);
              }
            }}
            onOpenConversation={onOpenConversation}
            onLoadedTrace={setActiveTrace}
            scopeInHeader
          />
        </div>
      </RouteDialog>
    </RouteDialogCloseProvider>
  );
}
