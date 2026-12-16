import {
  formatModelDisplayName,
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
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { Link } from 'react-router';
import { machinesQuery, registeredMachines, useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { relativeTime } from '../board/rel-time.js';
import { reportStatusWord } from '../board/status-words.js';
import { ThreadLink } from '../board/thread-link.js';
import { CHAT_BODY_CLS } from '../components/chat/chat-body.js';
import { LiveRow, TYPING_JOINED_CLS } from '../components/chat/live-row.js';
import {
  type BubbleRun,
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
import { MachineName, machineDisplayName } from '../components/machine-label.js';
import { ModelMark, resolveModelClientEntry } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../components/ui/marker.js';
import { Message, MessageContent } from '../components/ui/message.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { Segments as DocSegments, TodoGlanceContext } from '../detail/segments.js';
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
import type { DeliveryFlowMode, MessageDeliveryBinding } from './chief-delivery.js';
import { PendingQuestion } from './chief-question.js';
import { chiefRowShows } from './chief-row-kinds.js';
import { ChiefShipReceipt, DeliveryTurnAnchor } from './chief-ship-receipt.js';
import { TaskTrunk } from './chief-task-trunk.js';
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
import { CardFailureContext, turnErrorDetail } from './turn-failure.js';

function runAttr(joinsPrev: boolean, joinsNext: boolean): BubbleRun | undefined {
  if (joinsPrev && joinsNext) return 'middle';
  if (joinsPrev) return 'last';
  if (joinsNext) return 'first';
  return undefined;
}

const MSG_COL_CLS = `relative min-w-0 flex-1 ${CHAT_BODY_CLS} text-(--foreground) [&_.chat-para+.chat-para]:mt-0.5!`;
const BUBBLE_COL_CLS = `relative ${MESSAGE_COL_MAX_CLS} flex-none gap-0`;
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
              to={channelHref(channel.projectId)}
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

function TaskStartedRow({ todoId, title }: { todoId: string; title: string | null }) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  return (
    <MessageScrollerItem
      style={SCROLLER_ITEM_STYLE}
      data-testid="chief-task-started"
      className={EVENT_ROW_CLS}
    >
      {glance !== undefined ? (
        <TaskTrunk todoIds={[todoId]} rooted={false} />
      ) : (
        <span className="text-ui text-foreground">
          <TaskChip todoId={todoId} label={title ?? t('任务')} />
        </span>
      )}
    </MessageScrollerItem>
  );
}

function TaskFailureRow({ item }: { item: Extract<GroupedRow['item'], { kind: 'task-failure' }> }) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(item.todoId);
  const taskTitle = item.title ?? glance?.title;
  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className="my-3">
      <NoticeLine
        tone="danger"
        testId="chief-task-failure"
        label={
          taskTitle !== undefined && taskTitle !== ''
            ? t('{title} 失败：{summary}', { title: taskTitle, summary: item.summary })
            : item.summary
        }
        detail={item.detail !== undefined ? { lines: [], raw: item.detail } : undefined}
        detailTestId="chief-task-failure-raw"
        actions={
          <>
            {item.detail === undefined && item.runId !== undefined && (
              <RunTraceLink runId={item.runId} />
            )}
            <ThreadLink todoId={item.todoId} className={NOTICE_ACTION_CLS}>
              {t('查看任务')}
            </ThreadLink>
          </>
        }
      />
    </MessageScrollerItem>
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
      return LIVE_TURN_KEY;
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
    case 'task-failure':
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
  onWithdraw?: ((messageId: string, text: string) => void) | undefined;
  unsentActions?: UnsentActions | undefined;
  entering?: boolean;
  joinsPrev?: boolean;
  joinsNext?: boolean;
  blockGap?: boolean;
  continuesChannel?: boolean;
  started?: readonly string[];
  glancesReady?: boolean;
  delivery?: MessageDeliveryBinding | undefined;
  deliveryFlow?: DeliveryFlowMode;
  deliveryFocused?: boolean;
  onFixtureShip?: ((todoId: string, target: string | null) => void) | undefined;
  readOnly?: boolean;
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
  const name = notice.machineName;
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
        return found === undefined ? [] : [machineDisplayName(found)];
      })
      .join(' → ');
    return resolved === '' ? undefined : resolved;
  };

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function MachineFallbackNote({
  fromId,
  toId,
  text,
}: {
  fromId: string;
  toId: string;
  text: string;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const machines = useMachines(teamId, live).data ?? [];
  const nameOf = (id: string) => {
    const found = machines.find((m) => m.id === id);
    return found === undefined ? id : machineDisplayName(found);
  };
  return (
    <NoticeLine icon={null} testId="chief-machine-fallback">
      {t(text, { from: nameOf(fromId), to: nameOf(toId) })}
    </NoticeLine>
  );
}

export const ChiefStreamRow = memo(function ChiefStreamRow({
  item,
  onWithdraw,
  unsentActions,
  entering = false,
  joinsPrev = false,
  joinsNext = false,
  blockGap = false,
  continuesChannel = false,
  started = NO_TASKS,
  glancesReady = true,
  delivery,
  deliveryFlow = 'anchor',
  deliveryFocused = false,
  onFixtureShip,
  readOnly = false,
}: ChiefStreamRowProps) {
  const { t, locale } = useI18n();
  const highlightedSource = useContext(ReplySourceHighlightContext);
  const cardFailure = useContext(CardFailureContext);
  const hasStreamingText =
    item.kind === 'streaming' &&
    item.blocked !== true &&
    item.text !== undefined &&
    item.text !== '';
  const hadStreamedTextRef = useRef(false);
  if (hasStreamingText) hadStreamedTextRef.current = true;
  else if (item.kind !== 'streaming' && item.kind !== 'robot') hadStreamedTextRef.current = false;
  const robotMachineIds = item.kind === 'robot' ? item.machineIds : undefined;
  const resolvedMachine = useResolvedTurnMachines(robotMachineIds);
  const morphRowRef = useTypingToReplyMorph(
    item.kind === 'streaming' && item.blocked !== true && !hasStreamingText
      ? 'typing'
      : hasStreamingText || item.kind === 'robot'
        ? 'reply'
        : 'other',
  );
  useSyncExternalStore(questionState.subscribe, questionState.snapshot, () => 0);
  const quoted = highlightedSource?.quote ?? '';
  const highlightReplyGroup = useCallback(
    (group: ChatBubbleGroup) => group.source.includes(quoted) || quoted.includes(group.source),
    [quoted],
  );
  const highlight = (id: string | undefined) =>
    id !== undefined && id === highlightedSource?.sourceMessageId
      ? { [REPLY_HIGHLIGHT_ATTR]: '' }
      : {};
  if (!chiefRowShows(item, cardFailure)) return null;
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
  if (item.kind === 'error') {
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
  if (item.kind === 'chat-block')
    return <ChatBlockRow item={item} joinsPrev={joinsPrev} joinsNext={joinsNext} />;
  if (item.kind === 'handoff') return <HandoffRow todoId={item.todoId} />;
  if (item.kind === 'takeover') return <TakeoverCard item={item} />;
  if (item.kind === 'browser-entry') return <BrowserEntryRow url={item.url} />;
  if (item.kind === 'own-browser-setup') return <OwnBrowserSetupCard item={item} />;
  if (item.kind === 'secret-request') return <SecretRequestCard item={item} />;
  if (item.kind === 'task-card') return <TaskStartedRow todoId={item.todoId} title={item.title} />;
  if (item.kind === 'task-failure') return <TaskFailureRow item={item} />;
  if (item.kind === 'runner-offline') return <RunnerOfflineRow notice={item.notice} />;
  if (item.kind === 'memory-receipt') return <MemoryReceiptRow item={item} />;
  if (item.kind === 'note')
    return (
      <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
        {item.machineFallback !== undefined ? (
          <MachineFallbackNote
            fromId={item.machineFallback.fromId}
            toId={item.machineFallback.toId}
            text={item.text}
          />
        ) : (
          <NoticeLine icon={null} testId="chief-note">
            {item.key === undefined
              ? t(item.text, item.vars)
              : serverText(locale, item.key, item.vars)}
            {item.machineName && (
              <>
                <span className="underline decoration-current/40 underline-offset-3">
                  <MachineName machine={{ name: item.machineName }} compact />
                </span>
                {t(' 上')}
              </>
            )}
          </NoticeLine>
        )}
      </MessageScrollerItem>
    );
  if (item.kind === 'user') {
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
    const bubble = (
      <MessageBubble
        side="owner"
        data-testid="chief-bubble"
        run={runAttr(joinsPrev, joinsNext)}
        data-md={shown != null ? '' : undefined}
        {...(item.id != null ? { [REPLY_SOURCE_ATTR]: item.id } : {})}
        {...highlight(item.id)}
        {...(sending
          ? { 'data-delivery': 'sending' }
          : failed
            ? { 'data-delivery': 'failed' }
            : {})}
        {...(steering ? { 'data-steering': '' } : {})}
        className={shown != null ? BUBBLE_MD_CLS : undefined}
      >
        {reply !== null && <QuotedReplies quotes={reply.quotes} />}
        {shown != null ? bubbleText !== '' && <ChatMarkdown text={bubbleText} /> : bubbleText}
      </MessageBubble>
    );
    return (
      <MessageScrollerItem messageId={item.id} style={SCROLLER_ITEM_STYLE}>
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
  const asked = item.kind === 'question' ? plainQuestionText(item) : null;
  if (item.kind === 'question' && asked !== null)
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
        glancesReady={glancesReady}
        entering={entering}
      />
    );
  if (item.kind === 'question')
    return (
      <MessageScrollerItem messageId={item.id} style={SCROLLER_ITEM_STYLE}>
        <Message className={`chief-msg ${REPLY_ROW_CLS}`}>
          <MessageContent className={MSG_COL_MID_CLS} data-testid="chief-msg-col">
            <TaskTrunk todoIds={started} live={item.status === 'pending'} ready={glancesReady} />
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
  if (item.kind === 'streaming' && !hasStreamingText) {
    if (item.blocked === true) {
      const blocked = splitBlockedNotice(t(item.label, item.labelVars));
      return (
        <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
          {started.length > 0 && (
            <Message className={`${messageRowCls(joinsPrev)} mb-4`} data-testid="chief-msg">
              <MessageContent className={BUBBLE_COL_CLS} data-testid="chief-msg-col">
                <TaskTrunk todoIds={started} live ready={glancesReady} />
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
    return (
      <MessageScrollerItem style={SCROLLER_ITEM_STYLE}>
        <Message
          className={messageRowCls(joinsPrev && started.length === 0)}
          data-testid="chief-msg"
          data-run={runAttr(joinsPrev, joinsNext)}
        >
          <MessageContent ref={morphRowRef} className={BUBBLE_COL_CLS} data-testid="chief-msg-col">
            <TaskTrunk todoIds={started} live ready={glancesReady} />
            <LiveRow
              variant="chief"
              label={item.label}
              labelVars={item.labelVars}
              startedAt={item.startedAt}
              typingClassName={cn(REPLY_BUBBLE_SKIN_CLS, joinsPrev && TYPING_JOINED_CLS)}
            />
          </MessageContent>
        </Message>
      </MessageScrollerItem>
    );
  }
  const robotItem = item.kind === 'robot' ? item : null;
  const markdown = hasStreamingText
    ? item.text
    : robotItem?.plain !== undefined
      ? (serverTextOrNull(locale, robotItem.plain.key, robotItem.plain.vars) ??
        t(robotItem.plain.key, robotItem.plain.vars))
      : robotItem?.markdown;
  const whole = hasStreamingText
    ? (item.text ?? '')
    : (markdown ?? (robotItem !== null ? robotText(robotItem) : ''));
  const fallbackResolved =
    robotItem?.fallbackModel != null ? resolveModelClientEntry(robotItem.fallbackModel) : null;
  const fallbackNote =
    robotItem?.fallbackModel != null && fallbackResolved !== null ? (
      <span data-testid="chief-fallback-note" className="inline-flex items-center gap-1">
        <ModelMark modelId={fallbackResolved.modelId} provider={fallbackResolved.provider} />
        <span>
          {t('由备用模型 {model} 回答', { model: formatModelDisplayName(robotItem.fallbackModel) })}
        </span>
      </span>
    ) : undefined;
  const sourceHighlighted =
    robotItem !== null &&
    highlightedSource !== null &&
    highlightedSource.sourceMessageId === robotItem.id;
  const actions: MessageActions =
    robotItem === null
      ? { text: whole }
      : {
          at: robotItem.createdAt,
          text: whole,
          ...(resolvedMachine !== undefined ? { machine: resolvedMachine } : {}),
        };
  const shipItems = delivery !== undefined && !hasStreamingText ? delivery.shipItems : [];
  const inlineShipFooter =
    shipItems.length > 0 ? (
      <span data-testid="chief-delivery-receipts" className="inline">
        {shipItems.map((shipItem, idx) => (
          <Fragment key={shipItem.todo.id}>
            {idx > 0 && ' · '}
            <ChiefShipReceipt item={shipItem} onFixtureShip={onFixtureShip} readOnly={readOnly} />
          </Fragment>
        ))}
      </span>
    ) : null;
  const paragraphs = robotItem?.paragraphs ?? [];
  const hasBullets = robotItem?.bullets != null && robotItem.bullets.length > 0;
  const tailInLastParagraph = inlineShipFooter !== null && paragraphs.length > 0 && !hasBullets;
  const hasBody = hasStreamingText || whole.trim() !== '' || inlineShipFooter !== null;
  const pureHtmlAttachment =
    robotItem !== null &&
    markdown != null &&
    /^!\[[^\]\n]*\]\(attachment:[^)\s]+\.html?\)$/i.test(markdown.trim());
  const animateEnter = robotItem !== null && entering && !hadStreamedTextRef.current;
  const replyRun = runAttr(joinsPrev && started.length === 0, joinsNext);
  const bubble =
    markdown != null ? (
      <div
        data-testid={hasStreamingText ? 'chief-streaming-text' : 'chief-reply'}
        data-run={replyRun}
        className={`relative w-fit max-w-full has-[[data-full-width=true]]:w-full font-sans ${CHAT_BODY_CLS} text-(--foreground)`}
        {...(robotItem?.id != null ? { [REPLY_SOURCE_ATTR]: robotItem.id } : {})}
      >
        <ChatMarkdown
          text={markdown}
          fileMessageId={robotItem?.workspaceFileLinks === true ? robotItem.id : undefined}
          filePaths={robotItem?.workspaceFilePaths}
          bubbles
          bubbleFooter={inlineShipFooter}
          run={replyRun}
          surface={animateEnter ? ENTERING_COORDINATOR_SURFACE : STATIC_COORDINATOR_SURFACE}
          highlight={sourceHighlighted ? highlightReplyGroup : undefined}
        />
      </div>
    ) : (
      <MessageBubble
        side="coordinator"
        run={replyRun}
        data-testid="chief-reply"
        {...(robotItem?.id != null ? { [REPLY_SOURCE_ATTR]: robotItem.id } : {})}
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
          {paragraphs.map((p, j) => (
            <p key={j} className={j > 0 ? 'mt-3' : undefined}>
              <Segments segments={p} />
              {tailInLastParagraph && j === paragraphs.length - 1 && <> {inlineShipFooter}</>}
            </p>
          ))}
          {hasBullets && (
            <ul className="mt-1 list-disc ps-5">
              {robotItem.bullets?.map((b, j) => (
                <li key={`b${j}`}>
                  <Segments segments={b} />
                </li>
              ))}
            </ul>
          )}
          {!tailInLastParagraph && inlineShipFooter}
        </div>
      </MessageBubble>
    );
  return (
    <MessageScrollerItem messageId={robotItem?.id} style={SCROLLER_ITEM_STYLE}>
      <Message
        className={cn(
          messageRowCls(joinsPrev && started.length === 0, blockGap && started.length === 0),
          deliveryFocused &&
            'rounded-(--radius-card) bg-(--spot-soft) transition-colors duration-(--dur-base)',
        )}
        data-testid="chief-msg"
        data-run={runAttr(joinsPrev, joinsNext)}
      >
        <MessageContent
          ref={morphRowRef}
          className={
            pureHtmlAttachment ? 'relative w-full max-w-full flex-none gap-0' : BUBBLE_COL_CLS
          }
          data-testid="chief-msg-col"
        >
          <TaskTrunk todoIds={started} live={hasStreamingText} ready={glancesReady} />
          {deliveryFlow === 'anchor' && delivery?.anchorTodo != null && !hasStreamingText && (
            <DeliveryTurnAnchor
              todo={delivery.anchorTodo}
              projectName={delivery.anchorProjectName}
              createdAt={robotItem?.createdAt}
            />
          )}
          {hasBody &&
            (pureHtmlAttachment ? (
              bubble
            ) : (
              <MessageMeta
                side="coordinator"
                streaming={hasStreamingText}
                actions={actions}
                note={fallbackNote}
              >
                {bubble}
              </MessageMeta>
            ))}
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  );
});
