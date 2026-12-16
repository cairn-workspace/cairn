import {
  CHIEF_INPUT_PLACEHOLDER,
  CHIEF_INPUT_PLACEHOLDER_QUEUED,
  CHIEF_INPUT_PLACEHOLDER_STEERING,
  encodeReplyQuotes,
  replySummary,
} from '@cairn/shared';
import { ArrowDown } from 'lucide-react';
import {
  type CSSProperties,
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useConnected, useConnectionOutage } from '../api/connection-state.js';
import { useArchivedTodos, useMachines, useProjects, useSkills, useTodos } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useUnreadThreadIds } from '../board/use-thread-unread.js';
import { FadeScrollerViewport } from '../components/chat/fade-scroller-viewport.js';
import {
  FOLLOW_THRESHOLD,
  JumpToLatestButton,
  ReaderFollowContext,
  useReaderFollow,
  useReaderLeft,
} from '../components/chat/jump-to-latest.js';
import { NarrowColumnProvider } from '../components/chat/message-press-menu.js';
import { TimeDivider } from '../components/chat/message-time.js';
import type { UnsentActions } from '../components/chat/unsent-send-retry.js';
import { useArrivals } from '../components/growth.js';
import { machineSecondary } from '../components/machine-label.js';
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  useMessageScroller,
  useMessageScrollerScrollable,
} from '../components/ui/message-scroller.js';
import { ThreadUnreadContext, type TodoGlance, TodoGlanceContext } from '../detail/segments.js';
import { WorkspaceFileConversationContext } from '../detail/workspace-file-link.js';
import type { ChiefContent, ChiefStreamItem } from '../fixtures/records.js';
import { GenuiCapabilitiesProvider } from '../genui/capabilities-context.js';
import { useI18n } from '../i18n/provider.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import {
  type EarlierPages,
  VirtuosoStream,
  type VirtuosoStreamHandle,
} from '../oar/virtuoso-stream.js';
import { uploadMessageAttachments } from '../overlay/attachment-paste.js';
import { useFileDrop } from '../overlay/file-drop.js';
import type { MentionGroups } from '../overlay/mention-token.js';
import { useServerDraft } from '../overlay/use-server-draft.js';
import { turnRunIdOf } from '../runs/run-trace-link.js';
import { type BubbleRun, bubbleRuns } from './bubble-runs.js';
import {
  buildDeliveryBindings,
  type DeliveryFlowMode,
  type DeliveryTodo,
  type MergeNavMode,
  type PendingMergeItem,
  type ShipProjectMeta,
} from './chief-delivery.js';
import { ChiefStreamRow, chiefStreamRowKey, chiefStreamRowKeys } from './chief-message-rows.js';
import { ChiefConnectionBanner, ChiefOutageBanner } from './chief-outage-banner.js';
import { QuestionArrivals } from './chief-question.js';
import { chiefRowShows } from './chief-row-kinds.js';
import { PendingMergeStrip } from './chief-ship-receipt.js';
import { foldTaskCards, todoGlanceOf } from './chief-task-refs.js';
import { CompactionDialogHost } from './compaction-dialog.js';
import { serverDraftBinding } from './composer-binding.js';
import {
  type ComposerFacts,
  ComposerSurface,
  type ComposerSurfaceHandle,
} from './composer-surface.js';
import { resolveCoordinatorNotice } from './coordinator-outage.js';
import type { UnsentSends } from './outbox.js';
import { awaitingStream } from './question-lifecycle.js';
import { useQuestionPending } from './question-pending.js';
import { type QueuedMessage, QueueTabs } from './queue-tabs.js';
import { QuickReplies } from './quick-replies.js';
import { useQuoteMarks } from './quote-mark.js';
import { StagedQuotes } from './reply-quote-block.js';
import {
  draftFromSent,
  type ReplyQuoteDraft,
  ReplySourceHighlightContext,
  type StagedQuote,
  stagedQuote,
} from './reply-source-highlight.js';
import { SelectionReply } from './selection-reply.js';
import {
  type ChiefDisclosure,
  collapseThinkingRuns,
  discloseSteps,
  type GroupedRow,
  groupThreadEvents,
  type StreamRow,
} from './thread-activity.js';
import { streamDividers } from './time-dividers.js';
import { CardFailureContext, QueueWaitCard, TurnFailureCard } from './turn-failure.js';

const SCROLLER_ROOT_CLS = 'h-auto min-h-0 min-w-0 flex-1 pointer-fine:overscroll-none';
const SCROLLER_CONTENT_CLS =
  '@container/chat mx-auto flex w-full max-w-[68rem] min-w-0 flex-col justify-end gap-0 overflow-x-clip pt-8 [overflow-wrap:anywhere] [&_[data-slot=message-scroller-item]]:mx-auto [&_[data-slot=message-scroller-item]]:w-full [&_[data-slot=message-scroller-item]]:max-w-chat-gutter [&_[data-slot=message-scroller-item]]:px-4 [&_[data-slot=message-scroller-item]:has([data-immersive-html=true])]:max-w-[66rem]';

const VISIBLE_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };

interface StreamLayout {
  grouped: GroupedRow[];
  keys: (string | number)[];
  pinned: number[];
  runs: BubbleRun[];
  started: ReadonlyMap<GroupedRow['item'], readonly string[]>;
  dividers: (number | null)[];
  lastAt: number | null;
}

function layoutStream(
  list: readonly StreamRow[],
  previousAt: number | null,
  cardFailure: string | null,
  focusMessageId: string | null,
  disclosure: ChiefDisclosure,
  stepStreamStatus: OarStreamBadgeStatus | null = null,
): StreamLayout {
  const { rows: folded, startedBy } = foldTaskCards(groupThreadEvents(list));
  const grouped = discloseSteps(collapseThinkingRuns(folded), disclosure, stepStreamStatus).filter(
    ({ item }) => chiefRowShows(item, cardFailure),
  );
  const { dividers, lastAt } = streamDividers(grouped, previousAt, cardFailure);
  return {
    grouped,
    keys: chiefStreamRowKeys(grouped),
    pinned: grouped.flatMap(({ item }, n) =>
      (item.kind === 'question' && item.status === 'pending') ||
      (focusMessageId !== null && 'id' in item && item.id === focusMessageId)
        ? [n]
        : [],
    ),
    runs: bubbleRuns(grouped, previousAt, { cardFailure, startedBy }),
    started: startedBy,
    dividers,
    lastAt,
  };
}

function workingRowLast(stream: readonly ChiefStreamItem[]): readonly ChiefStreamItem[] {
  const at = stream.findIndex((item) => item.kind === 'streaming');
  const working = stream[at];
  const after = stream.slice(at + 1);
  if (working === undefined || after.length === 0 || after.some((item) => item.kind !== 'user'))
    return stream;
  return [...stream.slice(0, at), ...after, working];
}

import { CHIEF_DRAFT_STORAGE_KEY } from './draft-keys.js';

export function ChiefFollowArmed({ onAtBottom }: { onAtBottom: (atBottom: boolean) => void }) {
  const scrollable = useMessageScrollerScrollable();
  useEffect(() => {
    onAtBottom(!scrollable.end);
  }, [scrollable.end, onAtBottom]);
  return null;
}

export function ChiefScrollProvider({ children }: { children: React.ReactNode }) {
  const [atBottom, setAtBottom] = useState(true);
  const [readerLeft, setReaderLeft] = useState(false);
  const readerFollow = useMemo(() => ({ readerLeft, setReaderLeft }), [readerLeft]);
  return (
    <MessageScrollerProvider
      autoScroll={atBottom && !readerLeft}
      scrollEdgeThreshold={FOLLOW_THRESHOLD}
      defaultScrollPosition="end"
    >
      <ChiefFollowArmed onAtBottom={setAtBottom} />
      <ReaderFollowContext.Provider value={readerFollow}>{children}</ReaderFollowContext.Provider>
    </MessageScrollerProvider>
  );
}

export function useMentionGroups(): MentionGroups {
  const { live, teamId } = useLiveData();
  const projectsQ = useProjects(teamId, live);
  const skillsQ = useSkills(teamId, live);
  const machinesQ = useMachines(teamId, live);
  return useMemo(
    () => ({
      todo: [],
      agent: [],
      project: (projectsQ.data ?? []).map((p) => ({
        id: p.id,
        label: p.name,
        icon: p.icon ?? null,
      })),
      skill: (skillsQ.data ?? []).map((s) => ({
        id: s.id,
        label: s.name,
        subtitle: s.description ?? undefined,
      })),
      machine: (machinesQ.data ?? []).map((m) => ({
        id: m.id,
        label: m.name,
        subtitle: machineSecondary(m, machinesQ.data ?? []) ?? undefined,
        capabilities: m.capabilities ?? undefined,
      })),
    }),
    [projectsQ.data, skillsQ.data, machinesQ.data],
  );
}

export interface ChiefConversationProps {
  chief: ChiefContent;
  /**
   * How the transcript discloses work. `replies` (the Coordinator): messages, replies and cards. `steps` (a worker's
   * task): the same messages and replies, plus each run of thinking and tool steps as one closed trace. The composer is
   * the same either way.
   */
  disclosure?: ChiefDisclosure;
  stepStreamStatus?: OarStreamBadgeStatus | null | undefined;
  /** The model and context the composer shows; left out, the Coordinator thread's own (`chief.threadId`). */
  composerFacts?: ComposerFacts;
  /** Why this conversation takes no attachments; the composer keeps 添加附件, disabled, saying it. */
  attachBlocked?: string;
  /** Names the stream for its scroll memory when it is not a Coordinator thread (a worker session). */
  streamKey?: string;
  mentionGroups?: MentionGroups;
  onSettings?: () => void;
  onSend?: (text: string) => void | Promise<void>;
  onBlockedSend?: (() => void) | undefined;
  onRewind?: (messageId: string) => void | Promise<unknown>;
  onRetryGreeting?: () => void;
  onWithdraw?: (messageId: string) => Promise<void>;
  unsent?: UnsentSends | undefined;
  onStop?: (messageId?: string) => void;
  earlier?: EarlierPages;
  hero?: ReactNode;
  below?: ReactNode;
  heroCollapsed?: boolean;
  todoGlances?: ReadonlyMap<string, TodoGlance>;
  composerRef?: (node: HTMLDivElement | null) => void;
  day?: { earlier: number; today: ReactNode };
  lead?: ReactNode;
  draftScope?: string;
  draftStorageKey?: string;
  initialDraft?: string;
  prefill?: { text: string; key: number; merge?: boolean } | null;
  placeholder?: string;
  /** What the composer says while a turn runs; the Coordinator's steering line by default. */
  steeringPlaceholder?: string;
  composerReplacement?: ReactNode;
  hideComposer?: boolean;
  notice?: ReactNode;
  focusMessageId?: string | null;
  onFocusMessage?: (found: boolean) => void;
  todos?: readonly DeliveryTodo[];
  projectsById?: ReadonlyMap<string, Partial<ShipProjectMeta>>;
  deliveryFlow?: DeliveryFlowMode;
  mergeNav?: MergeNavMode;
  pendingMerges?: readonly PendingMergeItem[];
  onJumpToMessage?: (messageId: string) => void;
  onOpenTask?: (todoId: string) => void;
  onFixtureShip?: (todoId: string, target: string | null) => void;
  readOnly?: boolean;
}

export const ChiefConversation = memo(function ChiefConversation({
  chief,
  disclosure = 'replies',
  stepStreamStatus = null,
  composerFacts,
  attachBlocked,
  streamKey = chief.threadId ?? '',
  mentionGroups,
  onSettings,
  onSend,
  onBlockedSend,
  onRewind,
  onRetryGreeting,
  onWithdraw,
  unsent,
  onStop,
  earlier,
  hero,
  below,
  heroCollapsed = false,
  todoGlances,
  composerRef,
  day,
  lead,
  draftScope = 'chief',
  draftStorageKey = CHIEF_DRAFT_STORAGE_KEY,
  initialDraft = '',
  prefill = null,
  placeholder,
  steeringPlaceholder,
  composerReplacement,
  hideComposer = false,
  notice,
  focusMessageId = null,
  onFocusMessage,
  todos,
  projectsById,
  deliveryFlow = 'anchor',
  mergeNav = 'panel',
  pendingMerges,
  onJumpToMessage,
  onOpenTask,
  onFixtureShip,
  readOnly = false,
}: ChiefConversationProps) {
  const questionPending = useQuestionPending();
  const { t } = useI18n();
  const [replyQuotes, setReplyQuotes] = useState<readonly StagedQuote[]>([]);
  const replyQuotesRef = useRef(replyQuotes);
  replyQuotesRef.current = replyQuotes;
  const [highlightedSource, setHighlightedSource] = useState<StagedQuote | null>(null);
  const markedRanges = useMemo(
    () => replyQuotes.flatMap((quote) => (quote.range === undefined ? [] : [quote.range])),
    [replyQuotes],
  );
  useQuoteMarks(markedRanges);
  const quickKey = (chief.quickReplies ?? []).join('\n');
  const [preview, setPreview] = useState<{ key: string; text: string } | null>(null);
  const previewReply = preview !== null && preview.key === quickKey ? preview.text : null;
  const composerPlaceholder =
    previewReply ??
    (chief.outage != null
      ? t('可以继续说，恢复后按顺序处理')
      : chief.waitingTurn !== undefined || (chief.running === true && chief.noRunningTurn === true)
        ? t(CHIEF_INPUT_PLACEHOLDER_QUEUED)
        : chief.running === true
          ? (steeringPlaceholder ?? t(CHIEF_INPUT_PLACEHOLDER_STEERING))
          : (placeholder ?? t(CHIEF_INPUT_PLACEHOLDER)));
  const { live, teamId } = useLiveData();
  const todosQ = useTodos(teamId, live);
  const onAttachment =
    onSend != null && attachBlocked === undefined
      ? (files: File[]) => uploadMessageAttachments(files, t)
      : undefined;
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const { setReaderLeft } = useContext(ReaderFollowContext);
  const readerLeft = useReaderLeft();
  const reader = useReaderFollow();
  const onFocusMessageRef = useRef(onFocusMessage);
  onFocusMessageRef.current = onFocusMessage;
  const followSentRef = useRef(false);
  const [enteringKey, setEnteringKey] = useState<string | number | null>(null);
  const latestUserKeyRef = useRef<string | number | null>(null);
  const userKeyAtSendRef = useRef<string | number | null>(null);
  const prevStreamKeyRef = useRef(streamKey);
  useEffect(() => {
    if (prevStreamKeyRef.current === streamKey) return;
    prevStreamKeyRef.current = streamKey;
    setReplyQuotes((cur) => (cur.length === 0 ? cur : []));
    setHighlightedSource(null);
    setPreview(null);
    setDismissedFailure(null);
    setRetryingFailure(null);
    retryingRef.current = null;
    followSentRef.current = false;
    userKeyAtSendRef.current = null;
    setEnteringKey(null);
    if (focusMessageId !== null) return;
    reader.follow();
  }, [streamKey, reader, focusMessageId]);
  const [liveDraft, setLiveDraft] = useServerDraft({
    teamId,
    scope: draftScope,
    localKey: draftStorageKey,
    enabled: live,
    initial: initialDraft,
  });
  const liveDraftRef = useRef(liveDraft);
  liveDraftRef.current = liveDraft;
  const stopTurnRef = useRef<(() => void) | undefined>(undefined);
  const surfaceRef = useRef<ComposerSurfaceHandle | null>(null);
  const drop = useFileDrop(
    (onAttachment === undefined && attachBlocked === undefined) || composerReplacement != null
      ? undefined
      : (files) => surfaceRef.current?.attach(files),
    { refused: onAttachment === undefined },
  );
  const restoreToThread = (update: (current: string) => string) => {
    setLiveDraft(update);
    surfaceRef.current?.focus({ preventScroll: true });
  };
  const composerBinding = serverDraftBinding(
    onSend != null ? liveDraft : (chief.draft ?? ''),
    onSend != null ? (value: string) => setLiveDraft(value) : undefined,
  );
  const sendQuoted =
    onSend == null
      ? undefined
      : (quoted: readonly StagedQuote[], text: string) => {
          followSentRef.current = true;
          userKeyAtSendRef.current = latestUserKeyRef.current;
          const sent = onSend(quoted.length === 0 ? text : encodeReplyQuotes(quoted, text));
          const clearSent = () =>
            setReplyQuotes((current) => current.filter((quote) => !quoted.includes(quote)));
          if (sent instanceof Promise) {
            Promise.resolve(sent).then(clearSent, () => {
              followSentRef.current = false;
            });
          } else {
            clearSent();
          }
          return sent;
        };
  const sendFromComposer =
    sendQuoted === undefined
      ? undefined
      : (text: string) => sendQuoted(replyQuotesRef.current, text);
  const stageQuote = useCallback((draft: ReplyQuoteDraft, reply: string) => {
    setReplyQuotes((current) => [...current, stagedQuote(draft, reply)]);
    surfaceRef.current?.focus({ preventScroll: true });
  }, []);
  const prefillKey = prefill?.key;
  const prefillText = prefill?.text;
  const prefillMerge = prefill?.merge === true;
  useEffect(() => {
    if (prefillKey == null || prefillText == null) return;
    restoreToThread((cur) =>
      prefillMerge
        ? cur.trim() === ''
          ? prefillText
          : `${cur.trimEnd()}\n${prefillText}`
        : prefillText,
    );
  }, [prefillKey, prefillText, prefillMerge]);
  const archivedQ = useArchivedTodos(teamId, live);
  const glances = useMemo(() => {
    const active =
      todoGlances ?? new Map((todosQ.data ?? []).map((td) => [td.id, todoGlanceOf(td)]));
    const archived = (archivedQ.data ?? []).filter((td) => !active.has(td.id));
    if (archived.length === 0) return active;
    return new Map([...active, ...archived.map((td) => [td.id, todoGlanceOf(td)] as const)]);
  }, [todoGlances, todosQ.data, archivedQ.data]);
  const glancesReady = !live || todoGlances !== undefined || todosQ.isSuccess || todosQ.isError;
  const unread = useUnreadThreadIds(glances);
  const empty = (chief.stream?.length ?? 0) === 0;
  const heroLayout = empty && !heroCollapsed && !questionPending;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null);
  const setViewportRefs = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewportElement(node);
  }, []);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const virtuosoRef = useRef<VirtuosoStreamHandle | null>(null);
  const connected = useConnected();
  const outage = useConnectionOutage();
  const restoreSent = (text: string) => {
    followSentRef.current = false;
    const { quotes, body } = draftFromSent(text);
    if (quotes.length > 0) setReplyQuotes((current) => [...current, ...quotes]);
    if (body !== '') restoreToThread((cur) => (cur === '' ? body : `${cur}\n${body}`));
  };
  const restoreSentRef = useRef(restoreSent);
  restoreSentRef.current = restoreSent;
  const withdraw =
    onWithdraw == null
      ? undefined
      : (messageId: string, text: string) => {
          onWithdraw(messageId).then(
            () => restoreSent(text),
            () => {},
          );
        };
  const withdrawRef = useRef(withdraw);
  withdrawRef.current = withdraw;
  const withdrawSteer = useCallback(
    (messageId: string, text: string) => withdrawRef.current?.(messageId, text),
    [],
  );
  const unsentRef = useRef(unsent);
  unsentRef.current = unsent;
  const unsentActions = useMemo<UnsentActions>(
    () => ({
      retry: (outboxKey) => unsentRef.current?.retry(outboxKey),
      withdraw: (outboxKey) => {
        const text = unsentRef.current?.discard(outboxKey) ?? null;
        if (text !== null) restoreSentRef.current(text);
      },
    }),
    [],
  );
  const waitingRerun = chief.waitingRerun === true;
  const waitingMessageId = waitingRerun ? undefined : chief.waitingTurn?.messageId;
  const stoppable = waitingRerun || waitingMessageId !== undefined || chief.noRunningTurn !== true;
  const stopTurn = onStop === undefined || !stoppable ? undefined : () => onStop(waitingMessageId);
  stopTurnRef.current = stopTurn;
  const canStop = stopTurn !== undefined && (waitingRerun || chief.running === true);
  const allRows = useMemo(
    () =>
      awaitingStream(workingRowLast(chief.stream ?? [])).map((item, i) => ({
        item,
        i,
      })),
    [chief.stream],
  );
  const rows = useMemo(
    () =>
      allRows.filter(
        ({ item }) =>
          item.kind !== 'user' || (item.pending !== 'held' && item.pending !== 'queued'),
      ),
    [allRows],
  );
  const replyIds = useMemo(
    () =>
      rows.flatMap(({ item }) => (item.kind === 'robot' && item.id !== undefined ? [item.id] : [])),
    [rows],
  );
  const arrivedReplies = useArrivals(replyIds, chief.stream !== undefined, {
    scope: `${draftScope}:${chief.threadId ?? chief.threadTitle ?? ''}`,
    tailOnly: true,
  });
  const latestUser = rows.findLast(({ item }) => item.kind === 'user');
  const latestError = rows.findLast(({ item }) => item.kind === 'error');
  const latestUserKey =
    latestUser == null ? null : chiefStreamRowKey(latestUser.item, latestUser.i);
  latestUserKeyRef.current = latestUserKey;
  const keyAtSend = userKeyAtSendRef.current;
  const sentRowPosition =
    keyAtSend == null
      ? -1
      : rows.findIndex(({ item, i }) => chiefStreamRowKey(item, i) === keyAtSend);
  const latestUserPosition = latestUser == null ? -1 : rows.indexOf(latestUser);
  const isNewSentRow =
    followSentRef.current &&
    latestUserPosition >= 0 &&
    (keyAtSend == null || sentRowPosition >= 0) &&
    latestUserPosition > sentRowPosition;
  const activeEnteringKey = isNewSentRow ? latestUserKey : enteringKey;

  // A send lands the transcript at its end in the same frame: the user's own input is instant (motion.md).
  useLayoutEffect(() => {
    if (!followSentRef.current || latestUserPosition < 0) return;
    if (keyAtSend != null && sentRowPosition < 0) {
      followSentRef.current = false;
      return;
    }
    if (latestUserPosition <= sentRowPosition) return;
    followSentRef.current = false;
    setEnteringKey(latestUserKey);
    const vp = viewportRef.current;
    reader.follow();
    scrollToEnd();
    if (vp) {
      const targetMax = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (vp.scrollTop < targetMax) vp.scrollTop = targetMax;
    }
  }, [latestUserKey, keyAtSend, sentRowPosition, latestUserPosition, scrollToEnd, reader]);
  const queuedMessages: QueuedMessage[] = allRows.flatMap(({ item }) =>
    item.kind === 'user' && (item.pending === 'queued' || item.pending === 'held')
      ? [
          {
            id: item.id ?? item.outboxKey ?? '',
            text: replySummary(item.text),
            held: item.pending === 'held',
            sending: item.id == null,
          },
        ]
      : [],
  );
  const rawQueuedText = (message: QueuedMessage) => {
    const row = allRows.find(({ item }) => item.kind === 'user' && item.id === message.id);
    return row?.item.kind === 'user' ? row.item.text : message.text;
  };
  const capsules = (
    <StagedQuotes
      quotes={replyQuotes}
      onRemove={(removed) => {
        setReplyQuotes((current) => current.filter((quote) => quote !== removed));
        setHighlightedSource((current) => (current === removed ? null : current));
      }}
      onHighlight={setHighlightedSource}
    />
  );
  const queueTab = (
    <QueueTabs
      messages={queuedMessages}
      onRemove={
        onWithdraw === undefined
          ? undefined
          : (message) => {
              const raw = rawQueuedText(message);
              if (message.held) {
                withdraw?.(message.id, raw);
                return;
              }
              onWithdraw(message.id).then(
                () => restoreSent(raw),
                () => {},
              );
            }
      }
    />
  );
  const lastUserId = latestUser?.item.kind === 'user' ? (latestUser.item.id ?? null) : null;
  const retryLastUser = useMemo(
    () =>
      onRewind == null || lastUserId === null
        ? undefined
        : () => {
            followSentRef.current = true;
            return onRewind(lastUserId);
          },
    [onRewind, lastUserId],
  );
  const [dismissedFailure, setDismissedFailure] = useState<string | null>(null);
  const retryingRef = useRef<string | null>(null);
  const [retryingFailure, setRetryingFailure] = useState<string | null>(null);
  const clearRetry = useCallback((key: string) => {
    if (retryingRef.current !== key) return;
    retryingRef.current = null;
    setRetryingFailure(null);
  }, []);
  const startRetry = useCallback(
    (key: string, run: () => void | Promise<unknown>) => {
      if (retryingRef.current !== null) return;
      retryingRef.current = key;
      setRetryingFailure(key);
      const started = run();
      if (started === undefined) return;
      void Promise.resolve(started).catch(() => clearRetry(key));
    },
    [clearRetry],
  );
  const failure = useMemo(() => {
    if (latestError === undefined || latestError.item.kind !== 'error') return null;
    if (latestUser != null && latestUser.i > latestError.i) return null;
    const key = String(latestError.item.id ?? latestError.i);
    if (key === dismissedFailure) return null;
    const retry = latestUser == null ? onRetryGreeting : retryLastUser;
    return {
      key,
      id: latestError.item.id ?? null,
      error: latestError.item.error ?? { message: latestError.item.text },
      retry:
        retry === undefined
          ? undefined
          : () => {
              startRetry(key, retry);
            },
      retrying: retryingFailure === key,
    };
  }, [
    latestError,
    latestUser,
    dismissedFailure,
    onRetryGreeting,
    retryLastUser,
    retryingFailure,
    startRetry,
  ]);
  useEffect(() => {
    if (retryingFailure !== null && failure?.key !== retryingFailure) clearRetry(retryingFailure);
  }, [failure?.key, retryingFailure, clearRetry]);
  useEffect(() => {
    if (retryingFailure === null) return;
    const timer = window.setTimeout(() => clearRetry(retryingFailure), 15_000);
    return () => window.clearTimeout(timer);
  }, [retryingFailure, clearRetry]);
  const retryingRow = retryingFailure !== null && chief.running !== true;
  const shownRows = useMemo(
    () =>
      retryingRow
        ? [
            ...rows,
            {
              item: {
                kind: 'streaming' as const,
                label: '已重新发送，正在等 Coordinator 开始…',
                startedAt: Date.now(),
              },
              i: rows.length,
            },
          ]
        : rows,
    [rows, retryingRow],
  );
  const [dismissedWait, setDismissedWait] = useState<string | null>(null);
  const liveWait = rows.findLast(({ item }) => item.kind === 'streaming')?.item;
  const waitNow = liveWait?.kind === 'streaming' ? (liveWait.queueWait ?? null) : null;
  useEffect(() => {
    if (waitNow === null) setDismissedWait(null);
  }, [waitNow]);
  const queueWait = waitNow !== null && waitNow.kind !== dismissedWait ? waitNow : null;
  const offlineCards = useMemo(
    () =>
      (chief.stream ?? []).flatMap((item) =>
        item.kind === 'runner-offline'
          ? [{ machineName: item.notice.machineName, backAt: item.notice.backAt }]
          : [],
      ),
    [chief.stream],
  );
  const shownNotice = resolveCoordinatorNotice(
    chief.outage ?? null,
    queueWait,
    offlineCards,
    chief.outageMachines ?? [],
  );
  const shownOutage = shownNotice.outage;
  const threadRef =
    live && teamId !== undefined && chief.threadId != null
      ? { teamId, threadId: chief.threadId }
      : null;
  const shownQueueWait = shownNotice.queueWait;
  const cardFailure =
    connected && chief.outage == null && queueWait === null ? (failure?.id ?? null) : null;
  const dayEarlier = day?.earlier ?? 0;
  const [focusedDeliveryId, setFocusedDeliveryId] = useState<string | null>(null);
  useEffect(() => {
    if (focusedDeliveryId === null) return;
    const timer = window.setTimeout(() => setFocusedDeliveryId(null), 2400);
    return () => window.clearTimeout(timer);
  }, [focusedDeliveryId]);
  const [earlierLayout, streamLayout] = useMemo(() => {
    const before = layoutStream(
      shownRows.slice(0, dayEarlier),
      null,
      cardFailure,
      focusMessageId,
      disclosure,
      'done',
    );
    return [
      before,
      layoutStream(
        shownRows.slice(dayEarlier),
        before.lastAt,
        cardFailure,
        focusMessageId,
        disclosure,
        stepStreamStatus,
      ),
    ] as const;
  }, [shownRows, dayEarlier, cardFailure, focusMessageId, disclosure, stepStreamStatus]);
  const effectiveTodos = todos ?? todosQ.data ?? [];
  const deliveryBindings = useMemo(() => {
    const projectMap = projectsById ?? new Map<string, Partial<ShipProjectMeta>>();
    const earlierPart = buildDeliveryBindings(
      earlierLayout.grouped,
      earlierLayout.started,
      effectiveTodos,
      projectMap,
    );
    const currentPart = buildDeliveryBindings(
      streamLayout.grouped,
      streamLayout.started,
      effectiveTodos,
      projectMap,
    );
    if (earlierPart.byItem.size === 0) return currentPart.byItem;
    return new Map([...earlierPart.byItem, ...currentPart.byItem]);
  }, [
    earlierLayout.grouped,
    earlierLayout.started,
    streamLayout.grouped,
    streamLayout.started,
    effectiveTodos,
    projectsById,
  ]);
  const focusStreamIndex = useMemo(() => {
    if (focusMessageId === null || focusMessageId === '') return null;
    const index = streamLayout.grouped.findIndex(
      ({ item }) => 'id' in item && item.id === focusMessageId,
    );
    return index >= 0 ? index : null;
  }, [focusMessageId, streamLayout.grouped]);
  useEffect(() => {
    if (focusMessageId === null || focusMessageId === '') return;
    const activeRows =
      day == null ? streamLayout.grouped : [...earlierLayout.grouped, ...streamLayout.grouped];
    const hasMatch = activeRows.some(({ item }) => 'id' in item && item.id === focusMessageId);
    if (!hasMatch) {
      onFocusMessageRef.current?.(false);
      return;
    }
    flushSync(() => setReaderLeft(true));
    const selector = `[data-message-id="${CSS.escape(focusMessageId)}"]`;
    let frame = 0;
    let cancelled = false;
    let attempts = 0;
    const center = (target: Element) => {
      if (!scrollToMessage(focusMessageId, { align: 'center', behavior: 'instant' })) {
        target.scrollIntoView({ block: 'center' });
      }
    };
    if (focusStreamIndex !== null) {
      virtuosoRef.current?.scrollToIndex(focusStreamIndex, { align: 'center', behavior: 'auto' });
    }
    const tryJump = () => {
      if (cancelled) return;
      const target = viewportRef.current?.querySelector(selector) ?? null;
      if (target === null) {
        attempts += 1;
        if (attempts >= 20) {
          onFocusMessageRef.current?.(false);
          return;
        }
        frame = requestAnimationFrame(tryJump);
        return;
      }
      center(target);
      frame = requestAnimationFrame(() => {
        if (cancelled) return;
        const settled = viewportRef.current?.querySelector(selector) ?? null;
        if (settled !== null) center(settled);
        frame = requestAnimationFrame(() => {
          if (cancelled) return;
          const latestViewport = viewportRef.current;
          if (
            latestViewport !== null &&
            latestViewport.scrollHeight - latestViewport.scrollTop - latestViewport.clientHeight <=
              FOLLOW_THRESHOLD
          ) {
            setReaderLeft(false);
          }
          setFocusedDeliveryId(focusMessageId);
          onFocusMessageRef.current?.(true);
        });
      });
    };
    tryJump();
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [
    focusMessageId,
    day,
    streamLayout.grouped,
    earlierLayout.grouped,
    setReaderLeft,
    scrollToMessage,
  ]);
  const lastRobotIndex = rows.findLastIndex(({ item }) => item.kind === 'robot');
  const row = (
    item: GroupedRow['item'],
    i: number,
    run: BubbleRun | undefined,
    started: readonly string[] | undefined,
  ) => (
    <ChiefStreamRow
      item={item}
      entering={
        (activeEnteringKey !== null && chiefStreamRowKey(item, i) === activeEnteringKey) ||
        (item.kind === 'robot' && item.id !== undefined && arrivedReplies.has(item.id))
      }
      onWithdraw={onWithdraw != null ? withdrawSteer : undefined}
      {...(unsent !== undefined ? { unsentActions } : {})}
      joinsPrev={run?.joinsPrev === true}
      joinsNext={run?.joinsNext === true}
      blockGap={run?.blockGap === true}
      continuesChannel={run?.continuesChannel === true}
      {...(started !== undefined ? { started } : {})}
      glancesReady={glancesReady}
      delivery={deliveryBindings.get(item)}
      deliveryFlow={deliveryFlow}
      readOnly={readOnly}
      deliveryFocused={
        focusedDeliveryId !== null && item.kind === 'robot' && item.id === focusedDeliveryId
      }
      onFixtureShip={onFixtureShip}
    />
  );
  const quickAfter =
    lastRobotIndex >= 0 && !rows.slice(lastRobotIndex).some(({ item }) => item.kind === 'user')
      ? rows[lastRobotIndex]?.item
      : undefined;
  const quickReplies = (
    <QuickReplies
      replies={chief.quickReplies}
      hidden={questionPending}
      onPreview={(text) => setPreview(text === null ? null : { key: quickKey, text })}
      onSend={
        onSend == null
          ? undefined
          : (text) => {
              followSentRef.current = true;
              userKeyAtSendRef.current = latestUserKeyRef.current;
              return onSend(text);
            }
      }
    />
  );
  const streamEntry = (layout: StreamLayout, n: number) => {
    const entry = layout.grouped[n];
    if (entry === undefined) return null;
    const at = layout.dividers[n];
    return (
      <>
        {at != null && (
          <MessageScrollerItem style={VISIBLE_ITEM_STYLE}>
            <TimeDivider at={at} className="mt-5" />
          </MessageScrollerItem>
        )}
        {row(entry.item, entry.i, layout.runs[n], layout.started.get(entry.item))}
        {quickAfter !== undefined && entry.item === quickAfter && quickReplies}
      </>
    );
  };
  const renderRows = (layout: StreamLayout) =>
    layout.keys.map((key, n) => <Fragment key={key}>{streamEntry(layout, n)}</Fragment>);
  const estimatedItemHeight = useMemo(() => {
    const items = chief.stream;
    if (!items || items.length === 0) return 64;
    const start = Math.max(0, items.length - 12);
    let totalChars = 0;
    let count = 0;
    for (let i = start; i < items.length; i += 1) {
      const entry = items[i];
      if (!entry) continue;
      if ('text' in entry && typeof entry.text === 'string') {
        totalChars += entry.text.length;
        count += 1;
      } else if ('markdown' in entry && typeof entry.markdown === 'string') {
        totalChars += entry.markdown.length;
        count += 1;
      }
    }
    const avg = count > 0 ? totalChars / count : 0;
    return avg >= 140 ? 120 : 64;
  }, [chief.stream]);
  return (
    <CompactionDialogHost threadId={chief.threadId ?? null}>
      <QuestionArrivals>
        {heroLayout ? (
          hero != null || below != null ? (
            <div
              {...drop.bind}
              data-testid="chief-home-scroll"
              className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pointer-fine:overscroll-none pb-6"
            >
              {hero}
              {below}
            </div>
          ) : null
        ) : (
          <>
            <MessageScroller className={SCROLLER_ROOT_CLS} {...drop.bind}>
              <FadeScrollerViewport
                reserveEnd={false}
                ref={setViewportRefs}
                {...reader.viewportProps}
                data-testid="chief-body"
                className="pb-8 scrollbar-gutter-both data-pending-scroll:visible data-pending-scroll:opacity-0 [--scroll-fade-size:24px] [html[data-narrow-chrome]_&]:[--scroll-fade-size-top:120px] [html[data-narrow-chrome]_&]:[--scroll-fade-inset-top:72px]"
              >
                <MessageScrollerContent
                  ref={streamRef}
                  className={SCROLLER_CONTENT_CLS}
                  data-testid="chief-stream"
                >
                  <NarrowColumnProvider columnRef={streamRef}>
                    <TodoGlanceContext.Provider value={glances}>
                      <ThreadUnreadContext.Provider value={unread}>
                        <ReplySourceHighlightContext.Provider
                          value={
                            highlightedSource !== null && replyQuotes.includes(highlightedSource)
                              ? highlightedSource
                              : null
                          }
                        >
                          <CardFailureContext.Provider value={cardFailure}>
                            <WorkspaceFileConversationContext.Provider
                              value={chief.threadId ?? null}
                            >
                              <GenuiCapabilitiesProvider
                                sessionId={streamKey || 'chief'}
                                sendPrompt={
                                  onSend == null
                                    ? undefined
                                    : (prompt) => {
                                        void onSend(prompt);
                                      }
                                }
                              >
                                {lead}
                                {day == null ? (
                                  <VirtuosoStream
                                    cacheKey={streamKey}
                                    keys={streamLayout.keys}
                                    scrollParent={viewportElement}
                                    focusIndex={focusStreamIndex}
                                    earlier={earlier}
                                    hasEarlier={chief.hasEarlier === true}
                                    initialScroll="bottom"
                                    followOutput={!readerLeft}
                                    defaultItemHeight={estimatedItemHeight}
                                    listTestId="chief-virtual-rows"
                                    handleRef={virtuosoRef}
                                    renderRow={(n) => streamEntry(streamLayout, n)}
                                  />
                                ) : (
                                  <>
                                    <div data-testid="chief-earlier" className="opacity-60">
                                      {renderRows(earlierLayout)}
                                    </div>
                                    {day.today}
                                    {renderRows(streamLayout)}
                                  </>
                                )}
                              </GenuiCapabilitiesProvider>
                            </WorkspaceFileConversationContext.Provider>
                          </CardFailureContext.Provider>
                        </ReplySourceHighlightContext.Provider>
                      </ThreadUnreadContext.Provider>
                    </TodoGlanceContext.Provider>
                  </NarrowColumnProvider>
                </MessageScrollerContent>
              </FadeScrollerViewport>
              <JumpToLatestButton label={t('滚动到最新')} onClick={reader.follow}>
                <ArrowDown className="size-4" />
              </JumpToLatestButton>
            </MessageScroller>
            <SelectionReply
              containerRef={viewportRef}
              enabled={sendQuoted !== undefined && composerReplacement == null}
              onAddQuote={stageQuote}
              onSendQuote={(draft, text) => {
                const item = stagedQuote(draft, text);
                Promise.resolve(sendQuoted?.([item], '')).catch(() =>
                  setReplyQuotes((current) => [...current, item]),
                );
              }}
            />
          </>
        )}

        {!hideComposer && (outage.phase === 'reconnecting' || outage.phase === 'long-outage') ? (
          <ChiefConnectionBanner onRetry={outage.retryNow} />
        ) : shownOutage != null ? (
          <ChiefOutageBanner outage={shownOutage} thread={threadRef} onSettings={onSettings} />
        ) : shownQueueWait !== null ? (
          <QueueWaitCard
            key={shownQueueWait.kind}
            wait={shownQueueWait}
            onDismiss={() => setDismissedWait(shownQueueWait.kind)}
          />
        ) : failure !== null ? (
          <TurnFailureCard
            key={failure.key}
            error={failure.error}
            runId={turnRunIdOf(failure.id)}
            onRetry={failure.retry}
            retrying={failure.retrying}
            onDismiss={() => setDismissedFailure(failure.key)}
          />
        ) : (
          notice
        )}
        {!hideComposer &&
          composerReplacement == null &&
          mergeNav === 'inline' &&
          pendingMerges !== undefined &&
          pendingMerges.length > 0 &&
          onJumpToMessage !== undefined &&
          onOpenTask !== undefined && (
            <PendingMergeStrip
              items={pendingMerges}
              onJumpToMessage={onJumpToMessage}
              onOpenTask={onOpenTask}
            />
          )}
        {!hideComposer && (
          <div
            {...drop.bind}
            data-testid="chief-composer-block"
            data-turn={canStop ? 'active' : 'idle'}
            className="group/composer relative flex max-h-[65%] min-h-0 flex-none flex-col"
          >
            {composerReplacement ?? (
              <ComposerSurface
                key="thread"
                handleRef={surfaceRef}
                binding={composerBinding}
                editable={onSend != null}
                onSend={onSend != null ? sendFromComposer : onBlockedSend}
                onAttachment={onAttachment}
                attachBlocked={attachBlocked}
                mentionGroups={mentionGroups}
                stop={{
                  available: canStop,
                  onStop: () => stopTurnRef.current?.(),
                }}
                onCancelReply={replyQuotes.length === 0 ? undefined : () => setReplyQuotes([])}
                sendEmpty={replyQuotes.length > 0}
                placeholder={composerPlaceholder}
                composerRef={composerRef}
                tab={queueTab}
                above={capsules}
                context={chief.context}
                running={chief.running}
                threadId={chief.threadId ?? null}
                facts={composerFacts}
                dropActive={drop.active}
                seededFiles={live ? undefined : chief.composerFiles}
              />
            )}
          </div>
        )}
      </QuestionArrivals>
    </CompactionDialogHost>
  );
});
