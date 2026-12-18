import {
  CHIEF_INPUT_PLACEHOLDER,
  CHIEF_INPUT_PLACEHOLDER_QUEUED,
  CHIEF_INPUT_PLACEHOLDER_STEERING,
  encodeReplyQuotes,
  replySummary,
  type TodoRecord,
} from '@cairn/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { useConnected, useConnectionOutage } from '../api/connection-state.js';
import {
  BootstrapGateContext,
  skillsQuery,
  useArchivedTodos,
  useMachines,
  useProjects,
  useTodos,
} from '../api/hooks.js';
import { liveTextStore } from '../api/live-thinking.js';
import type { TurnRole } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { ArtifactScopeContext, threadArtifactScope } from '../board/artifact/artifact-scope.js';
import {
  extractChiefStreamMedia,
  MediaGalleryScope,
  MediaItemScope,
} from '../board/artifact/media-gallery.js';
import { useUnreadThreadIds } from '../board/use-thread-unread.js';
import { FadeScrollerViewport } from '../components/chat/fade-scroller-viewport.js';
import {
  FOLLOW_THRESHOLD,
  JumpToLatestButton,
  ReaderFollowContext,
  useReaderFollow,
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
import { resolveLatestInlineHtml } from '../detail/inline-html-policy.js';
import { ThreadUnreadContext, type TodoGlance, TodoGlancesProvider } from '../detail/segments.js';
import { WorkspaceFileConversationContext } from '../detail/workspace-file-link.js';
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
import type { ChiefContent, ChiefStreamItem } from '../types/records.js';
import { type BubbleRun, bubbleRuns } from './bubble-runs.js';
import {
  asKnownIdsSet,
  ChiefLiveStreamContext,
  ChiefStreamRow,
  chiefStreamRowKey,
  StreamTurnTracker,
} from './chief-message-rows.js';
import { ChiefConnectionBanner, ChiefOutageBanner } from './chief-outage-banner.js';
import { QuestionArrivals } from './chief-question.js';
import { useOptionalChiefRoot } from './chief-root-context.js';
import { chiefRowShows } from './chief-row-kinds.js';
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
import {
  CardFailureContext,
  QueueWaitCard,
  TurnFailureCard,
  TurnRoleContext,
} from './turn-failure.js';

const SCROLLER_ROOT_CLS =
  'h-auto min-h-0 min-w-0 flex-1 pointer-fine:overscroll-none [--scroll-fade-size:24px] [html[data-narrow-chrome]_&]:[--scroll-fade-size-top:120px] [html[data-narrow-chrome]_&]:[--scroll-fade-inset-top:72px]';
const SCROLLER_CONTENT_CLS =
  '@container/chat mx-auto flex w-full max-w-[68rem] min-w-0 flex-col justify-end gap-0 overflow-x-clip pt-8 [overflow-wrap:anywhere] [&_[data-slot=message-scroller-item]]:mx-auto [&_[data-slot=message-scroller-item]]:w-full [&_[data-slot=message-scroller-item]]:max-w-chat-gutter [&_[data-slot=message-scroller-item]]:px-4';
const SCROLLER_CONTENT_IMMERSIVE_CLS = `${SCROLLER_CONTENT_CLS} [&_[data-slot=message-scroller-item]:has([data-immersive-html=true])]:max-w-[66rem]`;

const VISIBLE_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };
const NOOP_STREAM_SUBSCRIBE = () => () => {};
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_QUEUED_MESSAGES: QueuedMessage[] = [];
const EMPTY_GLANCES_MAP: ReadonlyMap<string, TodoGlance> = new Map();
const todosGlancesCache = new WeakMap<readonly TodoRecord[], ReadonlyMap<string, TodoGlance>>();
const mergedGlancesCache = new WeakMap<
  ReadonlyMap<string, TodoGlance>,
  WeakMap<readonly TodoRecord[], ReadonlyMap<string, TodoGlance>>
>();

function buildTodosGlancesMap(todos: readonly TodoRecord[]): ReadonlyMap<string, TodoGlance> {
  if (todos.length === 0) return EMPTY_GLANCES_MAP;
  const cached = todosGlancesCache.get(todos);
  if (cached !== undefined) return cached;
  const map = new Map<string, TodoGlance>();
  for (const td of todos) map.set(td.id, todoGlanceOf(td));
  todosGlancesCache.set(todos, map);
  return map;
}

function buildGlancesMap(
  active: ReadonlyMap<string, TodoGlance>,
  archived: readonly TodoRecord[] | undefined,
): ReadonlyMap<string, TodoGlance> {
  if (archived === undefined || archived.length === 0) return active;
  let byArchived = mergedGlancesCache.get(active);
  const cached = byArchived?.get(archived);
  if (cached !== undefined) return cached;
  let merged: Map<string, TodoGlance> | null = null;
  for (const td of archived) {
    if (active.has(td.id)) continue;
    if (merged === null) merged = new Map(active);
    merged.set(td.id, todoGlanceOf(td));
  }
  const result = merged ?? active;
  if (byArchived === undefined) {
    byArchived = new WeakMap();
    mergedGlancesCache.set(active, byArchived);
  }
  byArchived.set(archived, result);
  return result;
}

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
  turns: Pick<StreamTurnTracker, 'keys'> = new StreamTurnTracker(),
): StreamLayout {
  const { rows: folded, startedBy } = foldTaskCards(groupThreadEvents(list));
  const grouped = discloseSteps(collapseThinkingRuns(folded), disclosure, stepStreamStatus).filter(
    ({ item }) => chiefRowShows(item, cardFailure),
  );
  const { dividers, lastAt } = streamDividers(grouped, previousAt, cardFailure);
  return {
    grouped,
    keys: turns.keys(grouped),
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

export function workingRowLast(stream: readonly ChiefStreamItem[]): readonly ChiefStreamItem[] {
  const at = stream.findIndex((item) => item.kind === 'streaming');
  const working = stream[at];
  const after = stream.slice(at + 1);
  if (
    working === undefined ||
    working.kind !== 'streaming' ||
    after.length === 0 ||
    after.some((item) => item.kind !== 'user')
  )
    return stream;
  const streamedText =
    working.blocked !== true && working.text !== undefined && working.text !== ''
      ? working.text
      : null;
  if (streamedText !== null) {
    const hasVisibleUserAfter = after.some(
      (item) => item.kind === 'user' && item.pending !== 'queued' && item.pending !== 'held',
    );
    if (!hasVisibleUserAfter) return stream;
    const { text: _drop, ...indicator } = working;
    return [
      ...stream.slice(0, at),
      {
        kind: 'robot',
        id: 'live-pre-steer-text',
        markdown: streamedText,
        seconds: '',
      },
      ...after,
      indicator,
    ];
  }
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

const MENTION_SKILLS_WARMUP_MS = 1_800;

function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.tagName === 'TEXTAREA') return true;
  if ('isContentEditable' in target && target.isContentEditable === true) return true;
  const host = typeof target.closest === 'function' ? target.closest('[contenteditable]') : target;
  const attr = host?.getAttribute('contenteditable')?.toLowerCase();
  return attr === '' || attr === 'true' || attr === 'plaintext-only';
}

export function useMentionGroups(): MentionGroups {
  const { live, teamId } = useLiveData();
  const qc = useQueryClient();
  const waitingForBootstrap = useContext(BootstrapGateContext);
  const [skillsWarm, setSkillsWarm] = useState(false);
  useEffect(() => {
    if (!live || teamId === undefined || skillsWarm) return;
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (isEditableFocusTarget(document.activeElement)) {
      setSkillsWarm(true);
      return;
    }
    const warm = () => setSkillsWarm(true);
    const onFocusIn = (event: Event) => {
      if (isEditableFocusTarget(event.target)) warm();
    };
    document.addEventListener('focusin', onFocusIn);
    const timer = window.setTimeout(() => {
      if (!waitingForBootstrap) void qc.prefetchQuery(skillsQuery(teamId));
    }, MENTION_SKILLS_WARMUP_MS);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      window.clearTimeout(timer);
    };
  }, [live, teamId, skillsWarm, waitingForBootstrap, qc]);
  const projectsQ = useProjects(teamId, live);
  const skillsQ = useQuery({
    ...skillsQuery(teamId),
    enabled: live && skillsWarm && teamId !== undefined && !waitingForBootstrap,
    ...(skillsWarm ? {} : { notifyOnChangeProps: [] }),
  });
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
        label: m.displayName,
        subtitle: machineSecondary(m, machinesQ.data ?? []) ?? undefined,
        online: m.online,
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
  turnRole?: TurnRole;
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
  onRetryTurn?: () => void | Promise<unknown>;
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
  knownMessageIds?: ReadonlySet<string>;
}

export const ChiefConversation = memo(function ChiefConversation({
  chief,
  disclosure = 'replies',
  turnRole = 'coordinator',
  stepStreamStatus = null,
  composerFacts,
  attachBlocked,
  streamKey = chief.threadId ?? '',
  mentionGroups,
  onSettings,
  onSend,
  onBlockedSend,
  onRetryTurn,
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
  knownMessageIds,
}: ChiefConversationProps) {
  const chiefRoot = useOptionalChiefRoot();
  const resolvedKnownIds = knownMessageIds ?? chiefRoot?.surface.knownMessageIds;
  const questionPending = useQuestionPending();
  const enclosingArtifactScope = useContext(ArtifactScopeContext);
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
  const stableQuickReplies = useMemo(
    () => (quickKey === '' ? undefined : quickKey.split('\n')),
    [quickKey],
  );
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
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const hasOnSend = onSend != null;
  const onAttachment = useMemo(
    () =>
      hasOnSend && attachBlocked === undefined
        ? (files: File[]) => uploadMessageAttachments(files, t)
        : undefined,
    [hasOnSend, attachBlocked, t],
  );
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const { readerLeft, setReaderLeft } = useContext(ReaderFollowContext);
  const reader = useReaderFollow();
  const onFocusMessageRef = useRef(onFocusMessage);
  onFocusMessageRef.current = onFocusMessage;
  const followSentRef = useRef(false);
  const [enteringKey, setEnteringKey] = useState<string | number | null>(null);
  const latestUserKeyRef = useRef<string | number | null>(null);
  const userKeyAtSendRef = useRef<string | number | null>(null);
  const prevStreamKeyRef = useRef(streamKey);
  useEffect(() => {
    const prevKey = prevStreamKeyRef.current;
    if (prevKey === streamKey) return;
    prevStreamKeyRef.current = streamKey;
    const claimedEmptyThread = prevKey === '' && streamKey !== '';
    setReplyQuotes((cur) => (cur.length === 0 ? cur : []));
    setHighlightedSource(null);
    setPreview(null);
    setDismissedFailure(null);
    setDismissedWait(null);
    setRetryingFailure(null);
    retryingRef.current = null;
    if (!claimedEmptyThread) {
      followSentRef.current = false;
      userKeyAtSendRef.current = null;
      setEnteringKey(null);
    }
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
  const boundDraft = hasOnSend ? liveDraft : (chief.draft ?? '');
  const boundSetDraft = useCallback((value: string) => setLiveDraft(value), [setLiveDraft]);
  const composerBinding = useMemo(
    () => serverDraftBinding(boundDraft, hasOnSend ? boundSetDraft : undefined, live),
    [boundDraft, hasOnSend, boundSetDraft, live],
  );
  const runFollowedSend = useCallback(
    (sendFn: () => void | Promise<void>, onPromiseResolved?: () => void) => {
      const rollback = () => {
        followSentRef.current = false;
      };
      followSentRef.current = true;
      userKeyAtSendRef.current = latestUserKeyRef.current;
      let sent: ReturnType<typeof sendFn>;
      try {
        sent = sendFn();
      } catch (error) {
        rollback();
        throw error;
      }
      if (sent instanceof Promise) {
        Promise.resolve(sent).then(() => {
          onPromiseResolved?.();
        }, rollback);
      } else {
        onPromiseResolved?.();
      }
      return sent;
    },
    [],
  );
  const sendQuoted = useMemo(
    () =>
      !hasOnSend
        ? undefined
        : (quoted: readonly StagedQuote[], text: string) => {
            const sendFn = onSendRef.current;
            if (sendFn == null) return undefined;
            const clearSent = () =>
              setReplyQuotes((current) => current.filter((quote) => !quoted.includes(quote)));
            return runFollowedSend(
              () => sendFn(quoted.length === 0 ? text : encodeReplyQuotes(quoted, text)),
              clearSent,
            );
          },
    [hasOnSend, runFollowedSend],
  );
  const sendFromComposer = useMemo(
    () =>
      sendQuoted === undefined
        ? undefined
        : (text: string) => sendQuoted(replyQuotesRef.current, text),
    [sendQuoted],
  );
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
      todoGlances ??
      (todosQ.data === undefined ? EMPTY_GLANCES_MAP : buildTodosGlancesMap(todosQ.data));
    return buildGlancesMap(active, archivedQ.data);
  }, [todoGlances, todosQ.data, archivedQ.data]);
  const glancesLoading = live && (todosQ.isPending || archivedQ.isPending);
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
  const chatStageRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const virtuosoRef = useRef<VirtuosoStreamHandle | null>(null);
  const readerLeftRef = useRef(readerLeft);
  readerLeftRef.current = readerLeft;
  useLayoutEffect(() => {
    const stage = chatStageRef.current;
    const dock = composerDockRef.current;
    if (heroLayout || stage === null || dock === null) return;
    const syncDockHeight = () => {
      const nextH = Math.ceil(dock.getBoundingClientRect().height);
      const prevRaw = stage.style.getPropertyValue('--composer-dock-h');
      const prevH = prevRaw === '' ? -1 : Number.parseFloat(prevRaw);
      if (prevH === nextH) return;
      const vp = viewportRef.current;
      const wasPinned =
        vp !== null &&
        !readerLeftRef.current &&
        vp.scrollHeight - vp.scrollTop - vp.clientHeight <= 4;
      stage.style.setProperty('--composer-dock-h', `${nextH}px`);
      if (wasPinned && vp !== null) {
        vp.scrollTop = vp.scrollHeight - vp.clientHeight;
      }
    };
    syncDockHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncDockHeight);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [heroLayout]);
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
  const hasNonBlockedStreamingItem = useMemo(
    () =>
      (chief.stream ?? []).some(
        (item) =>
          item.kind === 'streaming' && item.blocked !== true && item.queueWait === undefined,
      ),
    [chief.stream],
  );
  const chiefThreadKey = chief.threadId ?? null;
  const watchLiveText = live && chiefThreadKey !== null && !hasNonBlockedStreamingItem;
  const hasLiveText = useSyncExternalStore(
    watchLiveText ? liveTextStore.subscribe : NOOP_STREAM_SUBSCRIBE,
    () =>
      watchLiveText && chiefThreadKey !== null
        ? liveTextStore.preSteerUserIds(chiefThreadKey).size === 0 &&
          liveTextStore.getVisible(chiefThreadKey, asKnownIdsSet(resolvedKnownIds)) !== ''
        : false,
    () => false,
  );
  const liveStreamValue = useMemo(
    () => ({
      threadId: chiefThreadKey,
      knownIds: resolvedKnownIds ?? EMPTY_STRING_SET,
    }),
    [chiefThreadKey, resolvedKnownIds],
  );
  const allRows = useMemo(() => {
    const baseStream = chief.stream ?? [];
    const streamWithLiveText =
      hasLiveText && !hasNonBlockedStreamingItem
        ? [...baseStream, { kind: 'streaming' as const, label: '正在回复…' }]
        : baseStream;
    return awaitingStream(workingRowLast(streamWithLiveText)).map((item, i) => ({
      item,
      i,
    }));
  }, [chief.stream, hasLiveText, hasNonBlockedStreamingItem]);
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
  const rawArrivedReplies = useArrivals(replyIds, chief.stream !== undefined, {
    scope: `${draftScope}:${chief.threadId ?? chief.threadTitle ?? ''}`,
    tailOnly: true,
  });
  const arrivedRepliesKey = [...rawArrivedReplies].join('\n');
  const arrivedReplies = useMemo(
    () => (arrivedRepliesKey === '' ? EMPTY_STRING_SET : new Set(arrivedRepliesKey.split('\n'))),
    [arrivedRepliesKey],
  );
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

  useLayoutEffect(() => {
    if (!followSentRef.current) return;
    if (keyAtSend != null && sentRowPosition < 0 && latestUserPosition >= 0) {
      followSentRef.current = false;
      return;
    }
    if (latestUserPosition < 0 || (keyAtSend != null && latestUserPosition <= sentRowPosition)) {
      const latestAllUser = allRows.findLast(({ item }) => item.kind === 'user');
      if (
        latestAllUser?.item.kind === 'user' &&
        (latestAllUser.item.pending === 'queued' || latestAllUser.item.pending === 'held')
      ) {
        followSentRef.current = false;
        userKeyAtSendRef.current = null;
      }
      return;
    }
    followSentRef.current = false;
    setEnteringKey(latestUserKey);
    const vp = viewportRef.current;
    reader.follow();
    scrollToEnd();
    if (vp) {
      const targetMax = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (vp.scrollTop < targetMax) vp.scrollTop = targetMax;
    }
  }, [allRows, latestUserKey, keyAtSend, sentRowPosition, latestUserPosition, scrollToEnd, reader]);
  const allRowsRef = useRef(allRows);
  allRowsRef.current = allRows;
  const queuedMessages = useMemo<QueuedMessage[]>(() => {
    const list = allRows.flatMap(({ item }) =>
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
    return list.length === 0 ? EMPTY_QUEUED_MESSAGES : list;
  }, [allRows]);
  const removeReplyQuote = useCallback((removed: StagedQuote) => {
    setReplyQuotes((current) => current.filter((quote) => quote !== removed));
    setHighlightedSource((current) => (current === removed ? null : current));
  }, []);
  const capsules = useMemo(
    () =>
      replyQuotes.length === 0 ? null : (
        <StagedQuotes
          quotes={replyQuotes}
          onRemove={removeReplyQuote}
          onHighlight={setHighlightedSource}
        />
      ),
    [replyQuotes, removeReplyQuote],
  );
  const hasOnWithdraw = onWithdraw !== undefined;
  const onWithdrawRef = useRef(onWithdraw);
  onWithdrawRef.current = onWithdraw;
  const removeQueuedMessage = useCallback((message: QueuedMessage) => {
    const row = allRowsRef.current.find(
      ({ item }) => item.kind === 'user' && item.id === message.id,
    );
    const raw = row?.item.kind === 'user' ? row.item.text : message.text;
    if (message.held) {
      withdrawRef.current?.(message.id, raw);
      return;
    }
    onWithdrawRef.current?.(message.id).then(
      () => restoreSentRef.current(raw),
      () => {},
    );
  }, []);
  const queueTab = useMemo(
    () => (
      <QueueTabs
        messages={queuedMessages}
        onRemove={hasOnWithdraw ? removeQueuedMessage : undefined}
      />
    ),
    [queuedMessages, hasOnWithdraw, removeQueuedMessage],
  );
  const composerStop = useMemo(
    () => ({ available: canStop, onStop: () => stopTurnRef.current?.() }),
    [canStop],
  );
  const clearReplyQuotes = useCallback(() => setReplyQuotes([]), []);
  const retryFailedTurn = useMemo(
    () =>
      onRetryTurn == null
        ? undefined
        : () => {
            followSentRef.current = true;
            userKeyAtSendRef.current = null;
            reader.follow();
            scrollToEnd();
            const vp = viewportRef.current;
            if (vp) {
              const targetMax = Math.max(0, vp.scrollHeight - vp.clientHeight);
              if (vp.scrollTop < targetMax) vp.scrollTop = targetMax;
            }
            return onRetryTurn();
          },
    [onRetryTurn, reader, scrollToEnd],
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
    return {
      key,
      id: latestError.item.id ?? null,
      error: latestError.item.error ?? { message: latestError.item.text },
      retry:
        retryFailedTurn === undefined
          ? undefined
          : () => {
              startRetry(key, retryFailedTurn);
            },
      retrying: retryingFailure === key,
    };
  }, [latestError, latestUser, dismissedFailure, retryFailedTurn, retryingFailure, startRetry]);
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
                label:
                  turnRole === 'worker'
                    ? '已重新发送，正在等待任务继续…'
                    : '已重新发送，正在等 Coordinator 开始…',
                startedAt: Date.now(),
              },
              i: rows.length,
            },
          ]
        : rows,
    [rows, retryingRow, turnRole],
  );
  const [dismissedWait, setDismissedWait] = useState<string | null>(null);
  const liveWait = rows.findLast(
    ({ item }) => item.kind === 'streaming' && item.queueWait !== undefined,
  )?.item;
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
  const blockedOutage = shownOutage?.reason === 'runtime-block' ? shownOutage : null;
  const cardFailure =
    connected && (chief.outage == null || blockedOutage !== null) && queueWait === null
      ? (failure?.id ?? null)
      : null;
  const dayEarlier = day?.earlier ?? 0;
  const turnTracker = useMemo(() => new StreamTurnTracker(), [streamKey]);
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
        turnTracker,
      ),
    ] as const;
  }, [
    shownRows,
    dayEarlier,
    cardFailure,
    focusMessageId,
    disclosure,
    stepStreamStatus,
    turnTracker,
  ]);
  const latestInlineHtml = useMemo(() => {
    const combined =
      day == null ? streamLayout.grouped : [...earlierLayout.grouped, ...streamLayout.grouped];
    return resolveLatestInlineHtml(
      combined.map((entry) => ({
        id: String(chiefStreamRowKey(entry.item, entry.i)),
        markdown:
          entry.item.kind === 'robot' && entry.item.plain === undefined
            ? entry.item.markdown
            : undefined,
      })),
    );
  }, [day, earlierLayout.grouped, streamLayout.grouped]);
  const mediaConversationId = chief.threadId ?? null;
  const mediaConversationIdRef = useRef(mediaConversationId);
  mediaConversationIdRef.current = mediaConversationId;
  const mediaRows =
    day == null ? streamLayout.grouped : [...earlierLayout.grouped, ...streamLayout.grouped];
  const mediaRowsRef = useRef(mediaRows);
  mediaRowsRef.current = mediaRows;
  const getConversationMedia = useCallback(
    () => extractChiefStreamMedia(mediaRowsRef.current, mediaConversationIdRef.current),
    [],
  );
  const currentLiveStreamingIndex = streamLayout.grouped.findIndex(
    ({ item }) => item.kind === 'streaming' && item.blocked !== true,
  );
  const currentLiveRowKey =
    currentLiveStreamingIndex >= 0 ? String(streamLayout.keys[currentLiveStreamingIndex]) : null;
  const [turnStreamingState, setTurnStreamingState] = useState<{
    streamKey: string;
    firstKey: string | null;
    claimedFromEmpty: boolean;
  }>(() => ({ streamKey, firstKey: currentLiveRowKey, claimedFromEmpty: false }));
  if (turnStreamingState.streamKey !== streamKey) {
    if (
      turnStreamingState.streamKey === '' &&
      streamKey !== '' &&
      turnStreamingState.firstKey !== null
    ) {
      setTurnStreamingState({
        streamKey,
        firstKey: turnStreamingState.firstKey,
        claimedFromEmpty: true,
      });
    } else {
      setTurnStreamingState({
        streamKey,
        firstKey: currentLiveRowKey,
        claimedFromEmpty: false,
      });
    }
  } else if (
    currentLiveRowKey === null &&
    chief.running !== true &&
    turnStreamingState.firstKey !== null
  ) {
    setTurnStreamingState({ streamKey, firstKey: null, claimedFromEmpty: false });
  } else if (currentLiveRowKey !== null && turnStreamingState.firstKey === null) {
    setTurnStreamingState({
      streamKey,
      firstKey: currentLiveRowKey,
      claimedFromEmpty: false,
    });
  }
  const [composerScope, setComposerScope] = useState({ streamKey, scope: streamKey });
  if (composerScope.streamKey !== streamKey) {
    setComposerScope({
      streamKey,
      scope: composerScope.streamKey === '' ? composerScope.scope : streamKey,
    });
  }
  const animateLiveStatusEnter =
    currentLiveRowKey === null ||
    (!turnStreamingState.claimedFromEmpty &&
      (turnStreamingState.firstKey === null || currentLiveRowKey === turnStreamingState.firstKey));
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
  const quickAfter = useMemo(() => {
    const lastRobotIndex = rows.findLastIndex(({ item }) => item.kind === 'robot');
    return lastRobotIndex >= 0 &&
      !rows.slice(lastRobotIndex).some(({ item }) => item.kind === 'user')
      ? rows[lastRobotIndex]?.item
      : undefined;
  }, [rows]);
  const quickKeyRef = useRef(quickKey);
  quickKeyRef.current = quickKey;
  const onPreviewQuickReply = useCallback(
    (text: string | null) => setPreview(text === null ? null : { key: quickKeyRef.current, text }),
    [],
  );
  const onSendQuickReply = useCallback(
    (text: string) => {
      const sendFn = onSendRef.current;
      if (sendFn == null) return undefined;
      return runFollowedSend(() => sendFn(text));
    },
    [runFollowedSend],
  );
  const quickRepliesElement = useMemo(
    () => (
      <QuickReplies
        replies={stableQuickReplies}
        hidden={questionPending}
        onPreview={onPreviewQuickReply}
        onSend={hasOnSend ? onSendQuickReply : undefined}
      />
    ),
    [stableQuickReplies, questionPending, onPreviewQuickReply, hasOnSend, onSendQuickReply],
  );
  const withdrawOnRow = hasOnWithdraw ? withdrawSteer : undefined;
  const unsentActionsOnRow = unsent !== undefined ? unsentActions : undefined;
  const renderLayoutEntry = useCallback(
    (layout: StreamLayout, n: number) => {
      const entry = layout.grouped[n];
      if (entry === undefined) return null;
      const at = layout.dividers[n];
      const run = layout.runs[n];
      const started = layout.started.get(entry.item);
      const rowKey = chiefStreamRowKey(entry.item, entry.i);
      const rowKeyStr = String(rowKey);
      const inlineHtmlKey =
        latestInlineHtml !== null && rowKeyStr === latestInlineHtml.id
          ? latestInlineHtml.attachmentKey
          : undefined;
      let settledFollowerKey: string | null | undefined;
      if (entry.item.kind === 'question') {
        settledFollowerKey = null;
        for (let j = n + 1; j < layout.grouped.length; j += 1) {
          const nextKind = layout.grouped[j]?.item.kind;
          if (nextKind === 'robot' || nextKind === 'user') {
            settledFollowerKey = String(layout.keys[j]);
          }
        }
      }
      return (
        <>
          {at != null && (
            <MessageScrollerItem style={VISIBLE_ITEM_STYLE}>
              <TimeDivider at={at} className="mt-5" />
            </MessageScrollerItem>
          )}
          <MediaItemScope scopeId={rowKeyStr}>
            <ChiefStreamRow
              item={entry.item}
              entering={
                (activeEnteringKey !== null && rowKey === activeEnteringKey) ||
                (entry.item.kind === 'robot' &&
                  entry.item.id !== undefined &&
                  arrivedReplies.has(entry.item.id))
              }
              animateStatusEnter={entry.item.kind === 'streaming' ? animateLiveStatusEnter : true}
              onWithdraw={withdrawOnRow}
              {...(unsentActionsOnRow !== undefined ? { unsentActions: unsentActionsOnRow } : {})}
              joinsPrev={run?.joinsPrev === true}
              joinsNext={run?.joinsNext === true}
              blockGap={run?.blockGap === true}
              continuesChannel={run?.continuesChannel === true}
              {...(started !== undefined ? { started } : {})}
              inlineHtmlKey={inlineHtmlKey}
              {...(settledFollowerKey !== undefined ? { settledFollowerKey } : {})}
            />
          </MediaItemScope>
          {quickAfter !== undefined && entry.item === quickAfter && quickRepliesElement}
        </>
      );
    },
    [
      activeEnteringKey,
      animateLiveStatusEnter,
      arrivedReplies,
      latestInlineHtml,
      withdrawOnRow,
      unsentActionsOnRow,
      quickAfter,
      quickRepliesElement,
    ],
  );
  const renderStreamRow = useCallback(
    (n: number) => renderLayoutEntry(streamLayout, n),
    [renderLayoutEntry, streamLayout],
  );
  const renderRows = (layout: StreamLayout) =>
    layout.keys.map((key, n) => <Fragment key={key}>{renderLayoutEntry(layout, n)}</Fragment>);
  const replyHighlightValue = useMemo(
    () =>
      highlightedSource !== null && replyQuotes.includes(highlightedSource)
        ? highlightedSource
        : null,
    [highlightedSource, replyQuotes],
  );
  const estimatedItemHeight = useMemo(() => {
    const items = chief.stream;
    if (!items || items.length === 0) return 64;
    const start = Math.max(0, items.length - 12);
    let totalChars = 0;
    let count = 0;
    let userShort = 0;
    let richBlocks = 0;
    const tailLen = items.length - start;
    for (let i = start; i < items.length; i += 1) {
      const entry = items[i];
      const text =
        entry === undefined
          ? null
          : 'text' in entry && typeof entry.text === 'string'
            ? entry.text
            : 'markdown' in entry && typeof entry.markdown === 'string'
              ? entry.markdown
              : null;
      if (text !== null) {
        totalChars += text.length;
        count += 1;
        if (entry?.kind === 'user' && text.length <= 45) userShort += 1;
        if (text.includes('```') || text.includes('\n- ') || text.includes('\n1. ')) {
          richBlocks += 1;
        }
      }
    }
    const avg = count > 0 ? totalChars / count : 0;
    if (avg >= 140 && richBlocks >= 2) return 210;
    if (avg >= 140) return 140;
    if (userShort === tailLen && tailLen >= 4) return 40;
    return 64;
  }, [chief.stream]);
  const streamClassName =
    hasNonBlockedStreamingItem || (chief.stream ?? []).some((entry) => entry.kind === 'robot')
      ? SCROLLER_CONTENT_IMMERSIVE_CLS
      : SCROLLER_CONTENT_CLS;
  const composerDockContent = (
    <>
      {outage.phase === 'reconnecting' || outage.phase === 'long-outage' ? (
        <ChiefConnectionBanner onRetry={outage.retryNow} />
      ) : blockedOutage !== null ? (
        <TurnFailureCard
          key="runtime-block"
          error={{
            message: failure?.error.message ?? '',
            failureCode: blockedOutage.block.reason,
            block: blockedOutage.block,
            ...(blockedOutage.model == null ? {} : { model: blockedOutage.model }),
          }}
          turnRole={turnRole}
          onDismiss={() => {}}
        />
      ) : shownOutage != null && shownOutage.reason !== 'runtime-block' ? (
        <ChiefOutageBanner outage={shownOutage} thread={threadRef} onSettings={onSettings} />
      ) : shownQueueWait !== null ? (
        <QueueWaitCard
          key={shownQueueWait.kind}
          wait={shownQueueWait}
          turnRole={turnRole}
          onDismiss={() => setDismissedWait(shownQueueWait.kind)}
        />
      ) : failure !== null ? (
        <TurnFailureCard
          key={failure.key}
          error={failure.error}
          turnRole={turnRole}
          onRetry={failure.retry}
          retrying={failure.retrying}
          onDismiss={() => setDismissedFailure(failure.key)}
        />
      ) : (
        notice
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
              key={`thread:${composerScope.scope}`}
              handleRef={surfaceRef}
              binding={composerBinding}
              editable={hasOnSend}
              onSend={hasOnSend ? sendFromComposer : onBlockedSend}
              onAttachment={onAttachment}
              attachBlocked={attachBlocked}
              mentionGroups={mentionGroups}
              stop={composerStop}
              onCancelReply={replyQuotes.length === 0 ? undefined : clearReplyQuotes}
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
    </>
  );
  return (
    <TodoGlancesProvider glances={glances} loading={glancesLoading}>
      <CompactionDialogHost threadId={chief.threadId ?? null}>
        <QuestionArrivals>
          {heroLayout ? (
            <>
              {hero != null || below != null ? (
                <div
                  {...drop.bind}
                  data-testid="chief-home-scroll"
                  className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pointer-fine:overscroll-none pb-6"
                >
                  {hero}
                  {below}
                </div>
              ) : null}
              {composerDockContent}
            </>
          ) : (
            <div
              ref={chatStageRef}
              data-slot="chat-stage"
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <MessageScroller className={SCROLLER_ROOT_CLS} {...drop.bind}>
                <FadeScrollerViewport
                  reserveEnd={false}
                  ref={setViewportRefs}
                  {...reader.viewportProps}
                  data-testid="chief-body"
                  className={
                    hideComposer
                      ? 'pb-8 scrollbar-gutter-both data-pending-scroll:visible data-pending-scroll:opacity-0'
                      : 'pb-[calc(var(--composer-dock-h,62px)+var(--chat-end-space))] scrollbar-gutter-both data-pending-scroll:visible data-pending-scroll:opacity-0'
                  }
                >
                  <MessageScrollerContent
                    ref={streamRef}
                    className={streamClassName}
                    data-testid="chief-stream"
                  >
                    <NarrowColumnProvider columnRef={streamRef}>
                      <ThreadUnreadContext.Provider value={unread}>
                        <ReplySourceHighlightContext.Provider value={replyHighlightValue}>
                          <TurnRoleContext.Provider value={turnRole}>
                            <CardFailureContext.Provider value={cardFailure}>
                              <WorkspaceFileConversationContext.Provider
                                value={chief.threadId ?? null}
                              >
                                <ArtifactScopeContext.Provider
                                  value={
                                    threadArtifactScope(chief.threadId) ?? enclosingArtifactScope
                                  }
                                >
                                  <MediaGalleryScope mode="replace" getItems={getConversationMedia}>
                                    <ChiefLiveStreamContext.Provider value={liveStreamValue}>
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
                                          renderRow={renderStreamRow}
                                        />
                                      ) : (
                                        <>
                                          <div
                                            data-testid="chief-earlier"
                                            className="mb-2 border-b border-border-subtle pb-4 text-content-secondary"
                                          >
                                            {renderRows(earlierLayout)}
                                          </div>
                                          {day.today}
                                          {renderRows(streamLayout)}
                                        </>
                                      )}
                                    </ChiefLiveStreamContext.Provider>
                                  </MediaGalleryScope>
                                </ArtifactScopeContext.Provider>
                              </WorkspaceFileConversationContext.Provider>
                            </CardFailureContext.Provider>
                          </TurnRoleContext.Provider>
                        </ReplySourceHighlightContext.Provider>
                      </ThreadUnreadContext.Provider>
                    </NarrowColumnProvider>
                  </MessageScrollerContent>
                </FadeScrollerViewport>
                <JumpToLatestButton
                  label={t('滚动到最新')}
                  className={
                    hideComposer ? undefined : 'bottom-[calc(var(--composer-dock-h,62px)+0.75rem)]'
                  }
                >
                  <ArrowDown className="size-4" />
                </JumpToLatestButton>
              </MessageScroller>
              <SelectionReply
                key={`${draftScope}:${streamKey}`}
                resetKey={`${draftScope}:${streamKey}`}
                containerRef={viewportRef}
                bottomObstacleRef={composerDockRef}
                enabled={sendQuoted !== undefined && composerReplacement == null}
                onAddQuote={stageQuote}
                onSendQuote={(draft, text) => {
                  const item = stagedQuote(draft, text);
                  Promise.resolve(sendQuoted?.([item], '')).catch(() =>
                    setReplyQuotes((current) => [...current, item]),
                  );
                }}
              />
              <div
                ref={composerDockRef}
                data-slot="composer-dock"
                className="pointer-events-none absolute inset-x-0 bottom-0 z-(--z-floating) flex max-h-full min-h-0 flex-col [&>*]:pointer-events-auto"
              >
                {composerDockContent}
              </div>
            </div>
          )}
        </QuestionArrivals>
      </CompactionDialogHost>
    </TodoGlancesProvider>
  );
});
