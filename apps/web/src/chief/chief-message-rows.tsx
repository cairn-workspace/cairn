import {
  type MachineRecord,
  type RunnerOfflineContent,
  type StepQueueBlocked,
  serverText,
  serverTextOrNull,
} from '@cairn/shared';
import { QueryClientContext } from '@tanstack/react-query';
import { cn } from 'cn';
import { CircleAlert, CircleStop } from 'lucide-react';
import {
  type CSSProperties,
  createContext,
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Link, useLocation } from 'react-router';
import { activityLabel, activityStore } from '../api/activity.js';
import { machinesQuery, registeredMachines } from '../api/hooks.js';
import { liveTextStore } from '../api/live-thinking.js';
import { toMachineView } from '../api/machine-view.js';
import { useLiveData } from '../api/provider.js';
import { relativeTime } from '../board/rel-time.js';
import { reportStatusWord } from '../board/status-words.js';
import { ThreadLink, useThreadHref } from '../board/thread-link.js';
import { CHAT_BODY_CLS } from '../components/chat/chat-body.js';
import { LiveRow, TYPING_JOINED_CLS } from '../components/chat/live-row.js';
import {
  type BubbleRun,
  COORDINATOR_COL_MAX_CLS,
  MESSAGE_COL_MAX_CLS,
  MessageBubble,
  REPLY_BUBBLE_SKIN_CLS,
} from '../components/chat/message-bubble.js';
import { MessageMeta } from '../components/chat/message-meta.js';
import type { MessageActions } from '../components/chat/message-press-menu.js';
import {
  NOTICE_ACTION_CLS,
  NoticeLine,
  splitBlockedNotice,
} from '../components/chat/notice-line.js';
import { type UnsentActions, UnsentSendRetry } from '../components/chat/unsent-send-retry.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { useTypingToReplyMorph } from '../components/continuity-motion.js';
import { MachineName, useMachineNameOf } from '../components/machine-label.js';
import { ModelIdentity } from '../components/model-identity.js';
import { modelNameFor } from '../components/model-name.js';
import { Button } from '../components/ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../components/ui/marker.js';
import { Message, MessageContent } from '../components/ui/message.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import {
  Segments as DocSegments,
  linkTaskNumbers,
  TaskWord,
  type TodoGlance,
  TodoGlanceContext,
} from '../detail/segments.js';
import type { ChiefSegment } from '../fixtures/records.js';
import { useMinuteClock } from '../hooks/use-minute-clock.js';
import { useI18n } from '../i18n/provider.js';
import type { ChatBubbleGroup } from '../lib/markdown.js';
import { OarStepTrace, OarStreamItemView } from '../oar/stream-view.js';
import { parseAttachmentTokens, splitDraft } from '../overlay/attachment-paste.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { RunTraceLink, turnRunIdOf } from '../runs/run-trace-link.js';
import { settingsHref } from '../settings/settings-href.js';
import { isApprovalRequest } from './approval-card-model.js';
import { BrowserEntryRow } from './browser-entry-row.js';
import { ChatBlockRow } from './chat-block-row.js';
import { PendingQuestion } from './chief-question.js';
import { chiefRowShows } from './chief-row-kinds.js';
import { useCompactionOpen } from './compaction-dialog.js';
import { imPlatformLabel } from './im-channel.js';
import { MemoryReceiptRow } from './memory-receipt-row.js';
import { OwnBrowserSetupCard } from './own-browser-setup-card.js';
import { ApprovalAnswered, QuestionReceipt } from './question-answered-line.js';
import { plainQuestionText } from './question-item.js';
import { questionState } from './question-state.js';
import { QuotedReplies } from './reply-quote-block.js';
import {
  parseSentReply,
  REPLY_HIGHLIGHT_ATTR,
  REPLY_SOURCE_ATTR,
  ReplySourceHighlightContext,
} from './reply-source-highlight.js';
import { channelHref, useChannelOf } from './report-route.js';
import { SecretRequestCard } from './secret-request-card.js';
import { SentAttachments } from './sent-attachments.js';
import { TakeoverCard } from './takeover-card.js';
import type { ChannelMirror, GroupedRow } from './thread-activity.js';
import { TURN_ANCHOR_KEY_ATTR } from './turn-anchor.js';
import { CardFailureContext, turnErrorDetail } from './turn-failure.js';

function runAttr(joinsPrev: boolean, joinsNext: boolean): BubbleRun | undefined {
  if (joinsPrev && joinsNext) return 'middle';
  if (joinsPrev) return 'last';
  if (joinsNext) return 'first';
  return undefined;
}

const MSG_COL_CLS = `relative min-w-0 flex-1 ${CHAT_BODY_CLS} text-(--foreground) [&_.chat-para+.chat-para]:mt-0.5!`;
const BUBBLE_COL_CLS = `relative ${MESSAGE_COL_MAX_CLS} flex-none gap-0`;
const COORDINATOR_COL_CLS = `relative ${COORDINATOR_COL_MAX_CLS} flex-none gap-0`;
const BUBBLE_MD_CLS = '[&>:first-child]:mt-0! [&>:last-child]:mb-0!';

const SCROLLER_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };

const EVENT_ROW_CLS = 'mt-4';
const REPLY_ROW_CLS = 'mt-4';

function messageRowCls(joinsPrev: boolean, blockGap = false): string {
  if (joinsPrev) return 'mt-1';
  return blockGap ? 'mt-3' : 'mt-4';
}
const MSG_COL_MID_CLS = `${MSG_COL_CLS} gap-0`;

function CoordinatorSaid({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      <MessageBubble side="coordinator" className="max-w-[min(85%,42rem)]" data-testid={testId}>
        {children}
      </MessageBubble>
    </MessageScrollerItem>
  );
}

function segmentsText(segments: ChiefSegment[]): string {
  return segments.map((s) => (s.todo != null ? `#${s.todo}` : (s.text ?? ''))).join('');
}

function robotText(item: {
  paragraphs?: ChiefSegment[][];
  bullets?: ChiefSegment[][];
  markdown?: string;
}): string {
  if (item.markdown != null) return item.markdown;
  const lines = (item.paragraphs ?? []).map(segmentsText);
  for (const b of item.bullets ?? []) lines.push(`- ${segmentsText(b)}`);
  return lines.join('\n');
}

function TodoSegmentLink({ seq }: { seq: number }) {
  const { t } = useI18n();
  const glances = useContext(TodoGlanceContext);
  const known = [...(glances ?? [])].find(([, glance]) => glance.seq === seq);
  return known === undefined ? (
    <span>{t('任务')}</span>
  ) : (
    <TaskChip todoId={known[0]} label={known[1].title ?? t('任务')} />
  );
}

function TaskChip({ todoId, label }: { todoId: string; label: string }) {
  return (
    <DocSegments
      codeClassName="chat-code"
      segments={[{ text: label, style: 'mention', mentionKind: 'todo', mentionId: todoId }]}
    />
  );
}

const MIRROR_LINK_CLS =
  'relative flex-none text-(--chat-link) no-underline after:absolute after:-inset-x-1 after:-inset-y-1 hover:underline';

function ChannelMirrorRow({ mirror }: { mirror: ChannelMirror }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const channel = useChannelOf()(mirror.fromThreadId);
  const name =
    channel?.projectId === null
      ? t('Coordinator')
      : t('{channel} 频道', { channel: channel?.name ?? t('项目') });
  return (
    <MessageScrollerItem
      messageId={mirror.id}
      style={SCROLLER_ITEM_STYLE}
      className={EVENT_ROW_CLS}
      data-testid="chief-channel-mirror"
    >
      <Marker variant="separator" className="gap-1.5 text-ui text-content-secondary">
        <span className="flex min-w-0 shrink items-center gap-1.5">
          <span className="min-w-0 max-w-[50%] shrink-0 truncate" title={name}>
            {name}
          </span>
          <span className="flex-none" aria-hidden="true">
            ·
          </span>
          <span className="min-w-0 truncate text-content-secondary" title={mirror.title}>
            {mirror.title}
          </span>
          <span className="flex-none">{t(reportStatusWord(mirror))}</span>
          {channel?.projectId != null ? (
            <Link
              to={channelHref(channel.projectId, search)}
              aria-label={t('去{channel}', { channel: name })}
              className={MIRROR_LINK_CLS}
            >
              {t('去看')}
            </Link>
          ) : (
            <ThreadLink todoId={mirror.todoId} className={MIRROR_LINK_CLS}>
              {t('去看')}
            </ThreadLink>
          )}
        </span>
      </Marker>
    </MessageScrollerItem>
  );
}

function Segments({ segments }: { segments: ChiefSegment[] }) {
  return (
    <>
      {segments.map((s, i) => {
        if (s.todo != null) return <TodoSegmentLink key={i} seq={s.todo} />;
        if (s.code)
          return (
            <code key={i} translate="no" className={CODE_PILL_CLS}>
              {s.text}
            </code>
          );
        return s.strong ? <strong key={i}>{s.text}</strong> : <span key={i}>{s.text}</span>;
      })}
    </>
  );
}

function mentionedSeqsOf(item: GroupedRow['item']): Set<number> {
  const seqs = new Set<number>();
  if (item.kind !== 'robot') return seqs;
  for (const line of [...(item.paragraphs ?? []), ...(item.bullets ?? [])]) {
    for (const seg of line) {
      if (seg.todo != null) seqs.add(seg.todo);
    }
  }
  return seqs;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unmentionedStartedIds(
  todoIds: readonly string[],
  text: string,
  glances: ReadonlyMap<string, TodoGlance> | null,
  mentionedSeqs: ReadonlySet<number>,
): string[] {
  if (todoIds.length === 0 || glances === null) return [];
  const linked = text !== '' ? (linkTaskNumbers(text, glances) ?? []) : [];
  const linkedIds = new Set(
    linked.flatMap((seg) =>
      seg.style === 'mention' && seg.mentionKind === 'todo' && seg.mentionId !== undefined
        ? [seg.mentionId]
        : [],
    ),
  );
  return todoIds.filter((id) => {
    const glance = glances.get(id);
    if (glance === undefined || glance.internal === true) return false;
    const idMentioned = new RegExp(`todo:${escapeRegExp(id)}(?![\\w-])`).test(text);
    if (
      idMentioned ||
      linkedIds.has(id) ||
      (glance.seq !== undefined && mentionedSeqs.has(glance.seq))
    )
      return false;
    return true;
  });
}

function InlineStartedTasks({
  todoIds,
  live = false,
  standalone = false,
  className,
}: {
  todoIds: readonly string[];
  live?: boolean;
  standalone?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const glances = useContext(TodoGlanceContext);
  const threadHref = useThreadHref();
  const shown = todoIds.filter((id) => {
    const glance = glances?.get(id);
    return glance !== undefined && glance.internal !== true;
  });
  if (shown.length === 0) return null;
  return (
    <div
      data-testid="chief-inline-tasks"
      className={cn(
        'flex flex-wrap items-center gap-1.5',
        !standalone && 'mt-2 first:mt-0',
        className,
      )}
    >
      {shown.map((todoId) => (
        <TaskWord
          key={todoId}
          todoId={todoId}
          label={glances?.get(todoId)?.title ?? t('任务')}
          href={threadHref(todoId)}
          live={live}
        />
      ))}
    </div>
  );
}

const EMPTY_MENTIONED_SEQS: ReadonlySet<number> = new Set();

function useVisibleStarted(started: readonly string[]): string[] {
  const glances = useContext(TodoGlanceContext);
  return useMemo(
    () =>
      started.filter((id) => {
        const glance = glances?.get(id);
        return glance !== undefined && glance.internal !== true;
      }),
    [started, glances],
  );
}

function TaskStartedRow({ todoId, title }: { todoId: string; title: string | null }) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  return (
    <CoordinatorSaid testId="chief-task-started">
      {glance !== undefined ? (
        <InlineStartedTasks todoIds={[todoId]} standalone />
      ) : (
        <TaskChip todoId={todoId} label={title ?? t('任务')} />
      )}
    </CoordinatorSaid>
  );
}

function HandoffRow({ todoId }: { todoId: string }) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  return (
    <CoordinatorSaid testId="chief-handoff">
      {t('已转给任务')} <TaskChip todoId={todoId} label={glance?.title ?? t('任务')} />
    </CoordinatorSaid>
  );
}

function ForwardedFrom({ todoId }: { todoId: string }) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  return (
    <p className="mb-2 text-ui text-muted-foreground" data-testid="chief-forwarded-from">
      {t('来自任务')} <TaskChip todoId={todoId} label={glance?.title ?? t('任务')} />
    </p>
  );
}

const LIVE_TURN_KEY = 'live-turn';

export function chiefStreamRowKeys(
  rows: readonly { item: GroupedRow['item']; i: number }[],
): (string | number)[] {
  let turn: string | number | null = null;
  let slot = 0;
  return rows.map(({ item, i }) => {
    const key = chiefStreamRowKey(item, i);
    if (item.kind === 'user') {
      turn = key;
      slot = 0;
      return key;
    }
    if (turn === null || (item.kind !== 'robot' && item.kind !== 'streaming')) return key;
    return `${turn}:reply-${slot++}`;
  });
}

export function chiefStreamRowKey(item: GroupedRow['item'], index: number): string | number {
  switch (item.kind) {
    case 'user':
      return item.outboxKey != null ? `outbox-${item.outboxKey}` : (item.id ?? index);
    case 'streaming':
      return item.blocked === true || item.queueWait !== undefined
        ? `streaming-wait-${index}`
        : LIVE_TURN_KEY;
    case 'robot':
      return item.id ?? index;
    case 'step':
    case 'step-group':
      return item.id;
    case 'thinking':
    case 'thinking-group':
    case 'chat-block':
    case 'question':
    case 'handoff':
    case 'takeover':
    case 'browser-entry':
    case 'own-browser-setup':
    case 'secret-request':
    case 'task-card':
    case 'runner-offline':
    case 'stopped':
    case 'error':
    case 'note':
    case 'thread-report':
    case 'thread-message':
    case 'channel-mirror':
      return item.id ?? index;
    default:
      return index;
  }
}

interface ChiefStreamRowProps {
  item: GroupedRow['item'];
  turnAnchorKey?: string | number | undefined;
  onWithdraw?: ((messageId: string, text: string) => void) | undefined;
  unsentActions?: UnsentActions | undefined;
  entering?: boolean;
  animateStatusEnter?: boolean;
  joinsPrev?: boolean;
  joinsNext?: boolean;
  blockGap?: boolean;
  continuesChannel?: boolean;
  started?: readonly string[];
  glancesReady?: boolean;
}

export interface ChiefLiveStreamState {
  threadId: string | null;
  knownIds: ReadonlySet<string>;
}

export const ChiefLiveStreamContext = createContext<ChiefLiveStreamState | null>(null);

const NOOP_SUBSCRIBE = () => () => {};
const mutableKnownIdsCache = new WeakMap<ReadonlySet<string>, Set<string>>();

export function asKnownIdsSet(knownIds: ReadonlySet<string> | undefined): Set<string> | undefined {
  if (knownIds === undefined) return undefined;
  let cached = mutableKnownIdsCache.get(knownIds);
  if (cached === undefined) {
    cached = new Set(knownIds);
    mutableKnownIdsCache.set(knownIds, cached);
  }
  return cached;
}

const NO_TASKS: readonly string[] = [];

const STATIC_COORDINATOR_SURFACE = (children: ReactNode, surfaceRun: BubbleRun | undefined) => (
  <MessageBubble side="coordinator" run={surfaceRun} className="max-w-full">
    {children}
  </MessageBubble>
);

const ENTERING_COORDINATOR_SURFACE = (children: ReactNode, surfaceRun: BubbleRun | undefined) => (
  <MessageBubble side="coordinator" run={surfaceRun} className="max-w-full reply-enter">
    {children}
  </MessageBubble>
);

function CompactionRow({ id }: { id: string }) {
  const { t } = useI18n();
  const open = useCompactionOpen();
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className="my-3">
      <NoticeLine
        label={t('较早的对话已压缩')}
        testId="chief-compaction-divider"
        actions={
          <Button
            variant="ghost"
            size="sm"
            data-testid="chief-compaction-open"
            className={NOTICE_ACTION_CLS}
            onClick={() => open(id)}
          >
            {t('查看原文')}
          </Button>
        }
      />
    </MessageScrollerItem>
  );
}

function StoppedRow({
  id,
  todos,
}: {
  id: string | undefined;
  todos: { id: string; seq: number; title: string }[];
}) {
  const runId = turnRunIdOf(id);
  const link = runId === null ? null : <RunTraceLink runId={runId} />;
  const { t } = useI18n();
  const stoppedLabel = t('已停止，没有建任务。');
  if (todos.length === 0) {
    return (
      <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className="my-3">
        <NoticeLine label={stoppedLabel} testId="chief-stopped" icon={CircleAlert} actions={link} />
      </MessageScrollerItem>
    );
  }
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className="my-3">
      <Marker
        variant="separator"
        role="note"
        data-testid="chief-stopped"
        className="gap-1.5 text-ui text-content-secondary"
      >
        <MarkerIcon>
          <CircleStop />
        </MarkerIcon>
        <MarkerContent
          data-testid="failure-marker-label"
          className="text-pretty tabular-nums group-data-[variant=separator]/marker:flex-initial"
        >
          {t('已停止。停之前已经建了任务')}
          {todos.map((todo, n) => (
            <span key={todo.id}>
              {n === 0 ? ' ' : '、'}
              <TaskChip todoId={todo.id} label={todo.title} />
            </span>
          ))}
          {link !== null && <span className="ml-1 inline-flex align-middle">{link}</span>}
        </MarkerContent>
      </Marker>
    </MessageScrollerItem>
  );
}

const COORDINATOR_FIXES: Partial<
  Record<StepQueueBlocked['kind'], { label: string; href: string }[]>
> = {
  'runner-outdated': [{ label: '查看执行机', href: settingsHref('machines') }],
  'github-push-missing': [{ label: '查看执行机', href: settingsHref('machines') }],
  'claude-logged-out': [{ label: '添加 Claude 订阅', href: settingsHref('routing') }],
  'devin-subscription': [{ label: '添加 Devin 订阅', href: settingsHref('routing') }],
  'antigravity-subscription': [{ label: '添加 Antigravity 订阅', href: settingsHref('routing') }],
  'coordinator-provider-missing': [
    { label: '添加服务商', href: settingsHref('routing') },
    { label: '改 Coordinator 规则', href: COORDINATOR_ROUTING_HREF },
  ],
  'coordinator-provider-no-key': [
    { label: '填写 API key', href: settingsHref('routing') },
    { label: '换 Coordinator 模型', href: COORDINATOR_ROUTING_HREF },
  ],
};

export function CoordinatorFixLinks({ kind }: { kind: StepQueueBlocked['kind'] | undefined }) {
  const { t } = useI18n();
  const fixes = kind === undefined ? undefined : COORDINATOR_FIXES[kind];
  if (fixes === undefined) return null;
  return (
    <>
      {fixes.map((fix) => (
        <Button
          key={fix.label}
          variant="ghost"
          size="sm"
          className={NOTICE_ACTION_CLS}
          data-testid="queue-blocked-fix"
          render={<Link to={fix.href} />}
        >
          {t(fix.label)}
        </Button>
      ))}
    </>
  );
}

const RUNNER_CHECKS_MD = [
  '1. 电脑开着，没有休眠',
  '2. 能打开 Cairn 网页（网络和到服务器的线路正常）',
  '3. 运行 `cairn status`，未在运行时运行 `cairn start`',
  '4. 仍然失败时运行 `cairn logs -f`，把最后几行发给 Coordinator 分析',
];

function RunnerOfflineRow({ notice }: { notice: RunnerOfflineContent }) {
  const { t } = useI18n();
  const now = useMinuteClock();
  const count = (state: RunnerOfflineContent['todos'][number]['state']) =>
    notice.todos.filter((todo) => todo.state === state).length;
  const name = useMachineNameOf()(notice.machineId, notice.machineName);
  if (notice.backAt !== null) {
    const queued = count('waiting');
    const moved = count('moved');
    return (
      <CoordinatorSaid testId="chief-runner-offline">
        {count('started') > 0
          ? t('{name} 已恢复，{n} 个任务已开工。', { name, n: count('started') })
          : t('{name} 已恢复。', { name })}
        {queued > 0 && t('还有 {n} 个在排队。', { n: queued })}
        {moved > 0 && t('{n} 个已改到其他执行机。', { n: moved })}
      </CoordinatorSaid>
    );
  }
  const shown = notice.todos.filter((todo) => todo.state === 'waiting' || todo.state === 'moved');
  const waiting = count('waiting');
  return (
    <CoordinatorSaid testId="chief-runner-offline">
      <p className="m-0">
        <span className="font-medium">
          {notice.lastSeenAt > 0
            ? t('{name} 离线了。', { name })
            : t('{name} 从未连接。', { name })}
          {waiting > 0
            ? t('{n} 个任务在等它。', { n: waiting })
            : t('等它的任务都已改到其他执行机。')}
        </span>
        {notice.lastSeenAt > 0 &&
          t('最后在线 {ago}。', { ago: relativeTime(notice.lastSeenAt, now, t) })}
      </p>
      {shown.length > 0 && (
        <ul className="my-2 flex list-none flex-col gap-0.5 p-0">
          {shown.map((todo) => (
            <li key={todo.id}>
              <TaskChip todoId={todo.id} label={todo.title} />
              {todo.state === 'moved' && (
                <span className="text-content-secondary"> · {t('已改到其他执行机')}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="m-0">{t('请在 {name} 上按顺序检查：', { name })}</p>
      <ChatMarkdown text={RUNNER_CHECKS_MD.map((line) => t(line)).join('\n')} />
    </CoordinatorSaid>
  );
}

function useResolvedTurnMachines(ids: readonly string[] | undefined): string | undefined {
  const client = useContext(QueryClientContext);
  const { live, teamId } = useLiveData();
  const hasIds = ids !== undefined && ids.length > 0;

  useEffect(() => {
    if (client !== undefined && live && teamId !== undefined && hasIds) {
      void client.ensureQueryData(machinesQuery(teamId));
    }
  }, [client, live, teamId, hasIds]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (client === undefined || !hasIds || teamId === undefined) {
        return () => {};
      }
      return client.getQueryCache().subscribe(onStoreChange);
    },
    [client, hasIds, teamId],
  );

  const getSnapshot = (): string | undefined => {
    if (client === undefined || !hasIds || teamId === undefined) return undefined;
    const raw = client.getQueryData<MachineRecord[]>(['machines', teamId]);
    if (raw === undefined) return undefined;
    const machines = registeredMachines(raw);
    const resolved = ids
      .flatMap((id) => {
        const found = machines.find((m) => m.id === id);
        return found === undefined ? [] : [toMachineView(found).displayName];
      })
      .join(' → ');
    return resolved === '' ? undefined : resolved;
  };

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function ErrorStreamRow({ item }: { item: Extract<GroupedRow['item'], { kind: 'error' }> }) {
  const { t } = useI18n();
  const cardFailure = useContext(CardFailureContext);
  if (!chiefRowShows(item, cardFailure)) return null;
  const runId = turnRunIdOf(item.id);
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className="my-3">
      <NoticeLine
        label={t('未完成')}
        testId="chief-turn-error"
        tone="danger"
        detail={
          runId !== null
            ? undefined
            : item.error === undefined
              ? { lines: [], raw: item.text }
              : turnErrorDetail(item.error, t)
        }
        detailTestId="chief-turn-error-raw"
        actions={runId === null ? undefined : <RunTraceLink runId={runId} />}
      />
    </MessageScrollerItem>
  );
}

function NoteStreamRow({ item }: { item: Extract<GroupedRow['item'], { kind: 'note' }> }) {
  const { t, locale } = useI18n();
  const nameOf = useMachineNameOf();
  const vars =
    item.machineVars === undefined
      ? item.vars
      : {
          ...item.vars,
          ...Object.fromEntries(
            Object.entries(item.machineVars).map(([key, id]) => [
              key,
              nameOf(id, item.vars?.[key] ?? id),
            ]),
          ),
        };
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      <NoticeLine icon={null} testId="chief-note">
        {item.key === undefined ? t(item.text, vars) : serverText(locale, item.key, vars)}
        {item.machineName && (
          <>
            <span className="underline decoration-current/40 underline-offset-3">
              <MachineName machine={{ displayName: item.machineName }} compact />
            </span>
            {t(' 上')}
          </>
        )}
      </NoticeLine>
    </MessageScrollerItem>
  );
}

function UserStreamRow({
  item,
  turnAnchorKey,
  onWithdraw,
  unsentActions,
  entering,
  joinsPrev,
  joinsNext,
  continuesChannel,
}: {
  item: Extract<GroupedRow['item'], { kind: 'user' }>;
  turnAnchorKey?: string | number | undefined;
  onWithdraw?: ((messageId: string, text: string) => void) | undefined;
  unsentActions?: UnsentActions | undefined;
  entering: boolean;
  joinsPrev: boolean;
  joinsNext: boolean;
  continuesChannel: boolean;
}) {
  const { t } = useI18n();
  const highlightedSource = useContext(ReplySourceHighlightContext);
  const reply = parseSentReply(item.text);
  const shown = reply?.body ?? item.markdown;
  const split = splitDraft(shown ?? item.text);
  const sentFiles = parseAttachmentTokens(split.tokens.join('\n'));
  const bubbleText = sentFiles.length > 0 ? split.text.trim() : split.text;
  const showBubble = bubbleText !== '' || reply !== null || sentFiles.length === 0;
  const sending = item.delivery === 'sending';
  const failed = item.delivery === 'failed';
  const outboxKey = item.outboxKey;
  const steering = item.pending === 'steering';
  const actions: MessageActions = {
    at: item.createdAt,
    fallbackAt: item.at,
    text: item.text,
    onWithdraw:
      failed && outboxKey != null && unsentActions?.withdraw !== undefined
        ? () => unsentActions.withdraw?.(outboxKey)
        : steering && onWithdraw !== undefined && item.id != null
          ? () => onWithdraw(item.id ?? '', item.text)
          : undefined,
  };
  const channelNote =
    item.channel !== undefined && !continuesChannel ? (
      <span data-testid="chief-user-channel">
        {t('来自{platform}', { platform: imPlatformLabel(item.channel, t) })}
      </span>
    ) : undefined;
  const sourceHighlighted = item.id !== undefined && item.id === highlightedSource?.sourceMessageId;
  const bubble = (
    <MessageBubble
      side="owner"
      data-testid="chief-bubble"
      run={runAttr(joinsPrev, joinsNext)}
      data-md={shown != null ? '' : undefined}
      {...(item.id != null ? { [REPLY_SOURCE_ATTR]: item.id } : {})}
      {...(sourceHighlighted ? { [REPLY_HIGHLIGHT_ATTR]: '' } : {})}
      {...(sending ? { 'data-delivery': 'sending' } : failed ? { 'data-delivery': 'failed' } : {})}
      {...(steering ? { 'data-steering': '' } : {})}
      className={shown != null ? BUBBLE_MD_CLS : undefined}
    >
      {reply !== null && <QuotedReplies quotes={reply.quotes} />}
      {shown != null ? bubbleText !== '' && <ChatMarkdown text={bubbleText} /> : bubbleText}
    </MessageBubble>
  );
  return (
    <MessageScrollerItem
      messageId={item.id}
      style={SCROLLER_ITEM_STYLE}
      {...(turnAnchorKey !== undefined ? { [TURN_ANCHOR_KEY_ATTR]: String(turnAnchorKey) } : {})}
    >
      <Message
        className={`${messageRowCls(joinsPrev)} justify-end ${entering ? 'message-enter' : ''}`}
        data-testid="chief-msg"
        data-run={runAttr(joinsPrev, joinsNext)}
      >
        <MessageContent
          className={`${BUBBLE_COL_CLS} items-end pe-1.5`}
          data-testid="chief-msg-col"
        >
          {sentFiles.length > 0 && showBubble && (
            <div className="relative mb-2 max-w-full">
              <SentAttachments files={sentFiles} />
            </div>
          )}
          <MessageMeta side="owner" actions={actions} note={channelNote} disabled={sending}>
            {showBubble ? (
              bubble
            ) : (
              <div className="max-w-full">
                <SentAttachments files={sentFiles} />
              </div>
            )}
          </MessageMeta>
          {failed && (
            <UnsentSendRetry
              onRetry={
                outboxKey != null && unsentActions !== undefined
                  ? () => unsentActions.retry(outboxKey)
                  : undefined
              }
            />
          )}
          {sending && (
            <span role="status" className="sr-only" data-testid="chief-msg-sending">
              {t('发送中')}
            </span>
          )}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
}

function QuestionStreamRow({
  item,
  joinsPrev,
  joinsNext,
  blockGap,
  started,
  entering,
}: {
  item: Extract<GroupedRow['item'], { kind: 'question' }>;
  joinsPrev: boolean;
  joinsNext: boolean;
  blockGap: boolean;
  started: readonly string[];
  entering: boolean;
}) {
  useSyncExternalStore(questionState.subscribe, questionState.snapshot, () => 0);
  const visibleStarted = useVisibleStarted(started);
  const asked = plainQuestionText(item);
  if (asked !== null) {
    return (
      <ChiefStreamRow
        item={{
          kind: 'robot',
          id: item.id,
          markdown: asked,
          seconds: '',
          ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
        }}
        joinsPrev={joinsPrev}
        joinsNext={joinsNext}
        blockGap={blockGap}
        started={started}
        entering={entering}
      />
    );
  }
  return (
    <MessageScrollerItem messageId={item.id} style={SCROLLER_ITEM_STYLE}>
      <Message className={`chief-msg ${REPLY_ROW_CLS}`}>
        <MessageContent className={MSG_COL_MID_CLS} data-testid="chief-msg-col">
          {visibleStarted.length > 0 && (
            <InlineStartedTasks
              todoIds={visibleStarted}
              live={item.status === 'pending'}
              standalone
              className="mb-2"
            />
          )}
          {item.forwardedTodoId !== undefined && <ForwardedFrom todoId={item.forwardedTodoId} />}
          {item.status === 'pending' ? (
            questionState.isAnswerCommitting(item.requestId) ? null : (
              <PendingQuestion item={item} />
            )
          ) : isApprovalRequest(item.requestId) ? (
            <ApprovalAnswered item={item} />
          ) : (
            <QuestionReceipt item={item} />
          )}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
}

function BlockedStreamingRow({
  item,
  joinsPrev,
  started,
}: {
  item: Extract<GroupedRow['item'], { kind: 'streaming' }>;
  joinsPrev: boolean;
  started: readonly string[];
}) {
  const { t } = useI18n();
  const visibleStarted = useVisibleStarted(started);
  const blocked = splitBlockedNotice(t(item.label, item.labelVars));
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      {visibleStarted.length > 0 && (
        <Message className={`${messageRowCls(joinsPrev)} mb-4`} data-testid="chief-msg">
          <MessageContent className={BUBBLE_COL_CLS} data-testid="chief-msg-col">
            <MessageBubble side="coordinator" className="max-w-full">
              <InlineStartedTasks todoIds={visibleStarted} live standalone />
            </MessageBubble>
          </MessageContent>
        </Message>
      )}
      <NoticeLine
        label={blocked.label}
        info={blocked.info}
        testId="queue-blocked"
        tone="waiting"
        waiting
        actions={<CoordinatorFixLinks kind={item.blockedKind} />}
      />
    </MessageScrollerItem>
  );
}

function QueueWaitStreamingRow({
  item,
  joinsPrev,
  joinsNext,
  started,
  animateStatusEnter = true,
}: {
  item: Extract<GroupedRow['item'], { kind: 'streaming' }>;
  joinsPrev: boolean;
  joinsNext: boolean;
  started: readonly string[];
  animateStatusEnter?: boolean;
}) {
  const visibleStarted = useVisibleStarted(started);
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE}>
      <Message
        className={messageRowCls(joinsPrev)}
        data-testid="chief-msg"
        data-run={runAttr(joinsPrev, joinsNext)}
      >
        <MessageContent className={BUBBLE_COL_CLS} data-testid="chief-msg-col">
          {visibleStarted.length > 0 && (
            <MessageBubble side="coordinator" className="mb-1.5 max-w-full">
              <InlineStartedTasks todoIds={visibleStarted} live standalone />
            </MessageBubble>
          )}
          <LiveRow
            variant="chief"
            label={item.label}
            labelVars={item.labelVars}
            startedAt={item.startedAt}
            animateEnter={animateStatusEnter}
            typingClassName={cn(REPLY_BUBBLE_SKIN_CLS, joinsPrev && TYPING_JOINED_CLS)}
          />
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
}

function ResolvedRobotMeta({
  machineIds,
  at,
  text,
  note,
  children,
}: {
  machineIds: readonly string[];
  at: number | undefined;
  text: string;
  note: ReactNode;
  children: ReactElement;
}) {
  const resolvedMachine = useResolvedTurnMachines(machineIds);
  const actions: MessageActions = {
    at,
    text,
    ...(resolvedMachine !== undefined ? { machine: resolvedMachine } : {}),
  };
  return (
    <MessageMeta side="coordinator" streaming={false} actions={actions} note={note}>
      {children}
    </MessageMeta>
  );
}

function LiveStreamingContent({
  item,
  joinsPrev,
  joinsNext,
  started,
  liveHasText,
  onHasText,
  animateStatusEnter = true,
}: {
  item: Extract<GroupedRow['item'], { kind: 'streaming' }>;
  joinsPrev: boolean;
  joinsNext: boolean;
  started: readonly string[];
  liveHasText: boolean;
  onHasText: (has: boolean) => void;
  animateStatusEnter?: boolean;
}) {
  const { live } = useLiveData();
  const liveStream = useContext(ChiefLiveStreamContext);
  const liveThreadId = liveStream?.threadId ?? null;
  const canStreamLive = live && liveThreadId !== null;
  const storeLiveText = useSyncExternalStore(
    canStreamLive ? liveTextStore.subscribe : NOOP_SUBSCRIBE,
    () =>
      canStreamLive &&
      liveThreadId !== null &&
      liveTextStore.preSteerUserIds(liveThreadId).size === 0
        ? liveTextStore.getVisible(liveThreadId, asKnownIdsSet(liveStream?.knownIds))
        : '',
    () => '',
  );
  const storeActivity = useSyncExternalStore(
    canStreamLive ? activityStore.subscribe : NOOP_SUBSCRIBE,
    () => (canStreamLive && liveThreadId !== null ? activityStore.get(liveThreadId) : null),
    () => null,
  );
  const glances = useContext(TodoGlanceContext);
  const visibleStarted = useVisibleStarted(started);
  const effectiveStreamingText = storeLiveText !== '' ? storeLiveText : item.text;
  const liveActivity =
    canStreamLive && storeActivity !== null ? activityLabel(storeActivity) : null;
  const effectiveStreamingLabel = liveActivity?.label ?? item.label;
  const effectiveStreamingLabelVars = liveActivity?.vars ?? item.labelVars;
  const hasStreamingText = effectiveStreamingText !== undefined && effectiveStreamingText !== '';
  useLayoutEffect(() => {
    if (hasStreamingText !== liveHasText) {
      onHasText(hasStreamingText);
    }
  }, [hasStreamingText, liveHasText, onHasText]);
  const whole = effectiveStreamingText ?? '';
  const hasBody = whole.trim() !== '';
  const unmentioned = useMemo(
    () =>
      unmentionedStartedIds(
        visibleStarted,
        hasStreamingText ? whole : '',
        glances,
        EMPTY_MENTIONED_SEQS,
      ),
    [visibleStarted, hasStreamingText, whole, glances],
  );
  const trailingTasks = useMemo(
    () => (unmentioned.length > 0 ? <InlineStartedTasks todoIds={unmentioned} live /> : undefined),
    [unmentioned],
  );
  const replyRun = runAttr(joinsPrev, joinsNext);
  const bubble = hasStreamingText ? (
    <div
      data-testid="chief-streaming-text"
      data-run={replyRun}
      className={`relative w-fit max-w-full has-[[data-full-width=true]]:w-full font-sans ${CHAT_BODY_CLS} text-(--foreground)`}
    >
      <ChatMarkdown
        text={effectiveStreamingText}
        bubbles
        run={replyRun}
        surface={(children, surfaceRun) => (
          <MessageBubble side="coordinator" run={surfaceRun} className="max-w-full">
            {children}
          </MessageBubble>
        )}
        trailing={trailingTasks}
      />
    </div>
  ) : null;
  return (
    <>
      {!hasStreamingText ? (
        visibleStarted.length > 0 && (
          <MessageBubble side="coordinator" className="mb-1.5 max-w-full">
            <InlineStartedTasks todoIds={visibleStarted} live standalone />
          </MessageBubble>
        )
      ) : hasBody && bubble !== null ? (
        <MessageMeta side="coordinator" streaming actions={{ text: whole }}>
          {bubble}
        </MessageMeta>
      ) : (
        unmentioned.length > 0 && (
          <MessageBubble side="coordinator" run={replyRun} className="max-w-full">
            <InlineStartedTasks todoIds={unmentioned} live standalone />
          </MessageBubble>
        )
      )}
      <div className={cn('flex', hasStreamingText && 'mt-1')}>
        <LiveRow
          variant="chief"
          label={effectiveStreamingLabel}
          labelVars={effectiveStreamingLabelVars}
          startedAt={item.startedAt}
          animateEnter={animateStatusEnter}
          typingClassName={cn(
            REPLY_BUBBLE_SKIN_CLS,
            (hasStreamingText || joinsPrev) && TYPING_JOINED_CLS,
          )}
        />
      </div>
    </>
  );
}

function RobotReplyContent({
  item,
  markdown,
  pureHtmlAttachment,
  entering,
  joinsPrev,
  joinsNext,
  started,
  hadStreamedText,
}: {
  item: Extract<GroupedRow['item'], { kind: 'robot' }>;
  markdown: string | undefined;
  pureHtmlAttachment: boolean;
  entering: boolean;
  joinsPrev: boolean;
  joinsNext: boolean;
  started: readonly string[];
  hadStreamedText: boolean;
}) {
  const { t } = useI18n();
  const highlightedSource = useContext(ReplySourceHighlightContext);
  const glances = useContext(TodoGlanceContext);
  const visibleStarted = useVisibleStarted(started);
  const whole = markdown ?? robotText(item);
  const fallbackNote =
    item.fallbackModel != null ? (
      <span data-testid="chief-fallback-note" className="inline-flex items-center gap-1">
        <ModelIdentity mark model={{ modelId: item.fallbackModel }} />
        <span>
          {t('由备用模型 {model} 回答', { model: modelNameFor({ modelId: item.fallbackModel }) })}
        </span>
      </span>
    ) : undefined;
  const sourceHighlighted =
    highlightedSource !== null && highlightedSource.sourceMessageId === item.id;
  const quoted = highlightedSource?.quote ?? '';
  const highlightReplyGroup = useCallback(
    (group: ChatBubbleGroup) => group.source.includes(quoted) || quoted.includes(group.source),
    [quoted],
  );
  const unmentioned = useMemo(
    () => unmentionedStartedIds(visibleStarted, whole, glances, mentionedSeqsOf(item)),
    [visibleStarted, whole, glances, item],
  );
  const trailingTasks = useMemo(
    () =>
      unmentioned.length > 0 ? (
        <InlineStartedTasks todoIds={unmentioned} live={false} />
      ) : undefined,
    [unmentioned],
  );
  const hasBody = whole.trim() !== '';
  const animateEnter = entering && !hadStreamedText;
  const replyRun = runAttr(joinsPrev, joinsNext);
  if (!hasBody) {
    return unmentioned.length > 0 ? (
      <MessageBubble side="coordinator" run={replyRun} className="max-w-full">
        <InlineStartedTasks todoIds={unmentioned} live={false} standalone />
      </MessageBubble>
    ) : null;
  }
  const bubble =
    markdown != null ? (
      <div
        data-testid="chief-reply"
        data-run={replyRun}
        className={`relative w-fit max-w-full has-[[data-full-width=true]]:w-full font-sans ${CHAT_BODY_CLS} text-(--foreground)`}
        {...(item.id != null ? { [REPLY_SOURCE_ATTR]: item.id } : {})}
      >
        <ChatMarkdown
          text={markdown}
          fileMessageId={item.workspaceFileLinks === true ? item.id : undefined}
          filePaths={item.workspaceFilePaths}
          bubbles
          run={replyRun}
          surface={animateEnter ? ENTERING_COORDINATOR_SURFACE : STATIC_COORDINATOR_SURFACE}
          highlight={sourceHighlighted ? highlightReplyGroup : undefined}
          trailing={trailingTasks}
        />
      </div>
    ) : (
      <MessageBubble
        side="coordinator"
        run={replyRun}
        data-testid="chief-reply"
        {...(item.id != null ? { [REPLY_SOURCE_ATTR]: item.id } : {})}
      >
        <div
          data-slot="reply-bubble"
          data-testid="chief-reply-bubble"
          className={cn(
            'rounded-(--radius-tile) data-reply-highlight:bg-(--reply-bubble-highlight)',
            animateEnter && 'reply-enter',
          )}
          {...(sourceHighlighted ? { [REPLY_HIGHLIGHT_ATTR]: '' } : {})}
        >
          {(item.paragraphs ?? []).map((p, j) => (
            <p key={j} className={j > 0 ? 'mt-3' : undefined}>
              <Segments segments={p} />
            </p>
          ))}
          {item.bullets != null && item.bullets.length > 0 && (
            <ul className="mt-1 list-disc ps-5">
              {item.bullets.map((b, j) => (
                <li key={`b${j}`}>
                  <Segments segments={b} />
                </li>
              ))}
            </ul>
          )}
          {trailingTasks}
        </div>
      </MessageBubble>
    );
  const hasMachineIds = item.machineIds !== undefined && item.machineIds.length > 0;
  if (pureHtmlAttachment) return bubble;
  if (hasMachineIds) {
    return (
      <ResolvedRobotMeta
        machineIds={item.machineIds ?? []}
        at={item.createdAt}
        text={whole}
        note={fallbackNote}
      >
        {bubble}
      </ResolvedRobotMeta>
    );
  }
  return (
    <MessageMeta
      side="coordinator"
      streaming={false}
      actions={{ at: item.createdAt, text: whole }}
      note={fallbackNote}
    >
      {bubble}
    </MessageMeta>
  );
}

function AssistantReplyRow({
  item,
  entering,
  animateStatusEnter = true,
  joinsPrev,
  joinsNext,
  blockGap,
  started,
}: {
  item: Extract<GroupedRow['item'], { kind: 'robot' | 'streaming' }>;
  entering: boolean;
  animateStatusEnter?: boolean;
  joinsPrev: boolean;
  joinsNext: boolean;
  blockGap: boolean;
  started: readonly string[];
}) {
  const { t, locale } = useI18n();
  const [liveHasText, setLiveHasText] = useState(false);
  const hadStreamedTextRef = useRef(false);
  const hasText =
    item.kind === 'streaming' && ((item.text !== undefined && item.text !== '') || liveHasText);
  if (item.kind === 'streaming') hadStreamedTextRef.current = hasText;
  const morphRowRef = useTypingToReplyMorph(
    item.kind === 'robot' ? 'reply' : hasText ? 'other' : 'typing',
  );
  const handleHasText = useCallback((next: boolean) => {
    setLiveHasText(next);
  }, []);
  const robotMarkdown =
    item.kind === 'robot'
      ? item.plain !== undefined
        ? (serverTextOrNull(locale, item.plain.key, item.plain.vars) ??
          t(item.plain.key, item.plain.vars))
        : item.markdown
      : undefined;
  const pureHtmlAttachment =
    item.kind === 'robot' &&
    robotMarkdown != null &&
    /^!\[[^\]\n]*\]\(attachment:[^)\s]+\.html?\)$/i.test(robotMarkdown.trim());
  return (
    <MessageScrollerItem
      messageId={item.kind === 'robot' ? item.id : undefined}
      style={SCROLLER_ITEM_STYLE}
    >
      <Message
        className={messageRowCls(joinsPrev, (item.kind === 'robot' || hasText) && blockGap)}
        data-testid="chief-msg"
        data-run={runAttr(joinsPrev, joinsNext)}
      >
        <MessageContent
          ref={morphRowRef}
          className={
            pureHtmlAttachment ? 'relative w-full max-w-full flex-none gap-0' : COORDINATOR_COL_CLS
          }
          data-testid="chief-msg-col"
        >
          {item.kind === 'streaming' ? (
            <LiveStreamingContent
              item={item}
              joinsPrev={joinsPrev}
              joinsNext={joinsNext}
              started={started}
              liveHasText={liveHasText}
              onHasText={handleHasText}
              animateStatusEnter={animateStatusEnter}
            />
          ) : (
            <RobotReplyContent
              item={item}
              markdown={robotMarkdown}
              pureHtmlAttachment={pureHtmlAttachment}
              entering={entering}
              joinsPrev={joinsPrev}
              joinsNext={joinsNext}
              started={started}
              hadStreamedText={hadStreamedTextRef.current}
            />
          )}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
}

export const ChiefStreamRow = memo(function ChiefStreamRow({
  item,
  turnAnchorKey,
  onWithdraw,
  unsentActions,
  entering = false,
  animateStatusEnter = true,
  joinsPrev = false,
  joinsNext = false,
  blockGap = false,
  continuesChannel = false,
  started = NO_TASKS,
}: ChiefStreamRowProps) {
  if (item.kind === 'error') return <ErrorStreamRow item={item} />;
  if (!chiefRowShows(item, null)) return null;
  if (item.kind === 'step-group' || item.kind === 'step')
    return (
      <MessageScrollerItem messageId={item.id} style={SCROLLER_ITEM_STYLE}>
        <Message className={REPLY_ROW_CLS} data-testid="chief-step">
          <MessageContent className={BUBBLE_COL_CLS}>
            {item.kind === 'step-group' ? (
              <OarStepTrace steps={item.steps} traceState={item.traceState} />
            ) : (
              <OarStreamItemView item={item.step} />
            )}
          </MessageContent>
        </Message>
      </MessageScrollerItem>
    );
  if (item.kind === 'compaction') return <CompactionRow id={item.id} />;
  if (item.kind === 'stopped') return <StoppedRow id={item.id} todos={item.todos} />;
  if (item.kind === 'channel-mirror') return <ChannelMirrorRow mirror={item} />;
  if (item.kind === 'chat-block')
    return <ChatBlockRow item={item} joinsPrev={joinsPrev} joinsNext={joinsNext} />;
  if (item.kind === 'handoff') return <HandoffRow todoId={item.todoId} />;
  if (item.kind === 'takeover') return <TakeoverCard item={item} />;
  if (item.kind === 'browser-entry') return <BrowserEntryRow url={item.url} />;
  if (item.kind === 'own-browser-setup') return <OwnBrowserSetupCard item={item} />;
  if (item.kind === 'secret-request') return <SecretRequestCard item={item} />;
  if (item.kind === 'task-card') return <TaskStartedRow todoId={item.todoId} title={item.title} />;
  if (item.kind === 'runner-offline') return <RunnerOfflineRow notice={item.notice} />;
  if (item.kind === 'memory-receipt') return <MemoryReceiptRow item={item} />;
  if (item.kind === 'note') return <NoteStreamRow item={item} />;
  if (item.kind === 'user')
    return (
      <UserStreamRow
        item={item}
        turnAnchorKey={turnAnchorKey}
        onWithdraw={onWithdraw}
        unsentActions={unsentActions}
        entering={entering}
        joinsPrev={joinsPrev}
        joinsNext={joinsNext}
        continuesChannel={continuesChannel}
      />
    );
  if (item.kind === 'question')
    return (
      <QuestionStreamRow
        item={item}
        joinsPrev={joinsPrev}
        joinsNext={joinsNext}
        blockGap={blockGap}
        started={started}
        entering={entering}
      />
    );
  if (item.kind === 'streaming' && item.blocked === true)
    return <BlockedStreamingRow item={item} joinsPrev={joinsPrev} started={started} />;
  if (item.kind === 'streaming' && item.queueWait !== undefined)
    return (
      <QueueWaitStreamingRow
        item={item}
        joinsPrev={joinsPrev}
        joinsNext={joinsNext}
        started={started}
        animateStatusEnter={animateStatusEnter}
      />
    );
  return (
    <AssistantReplyRow
      item={item}
      entering={entering}
      animateStatusEnter={animateStatusEnter}
      joinsPrev={joinsPrev}
      joinsNext={joinsNext}
      blockGap={blockGap}
      started={started}
    />
  );
});
