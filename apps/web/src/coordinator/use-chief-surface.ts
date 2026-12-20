import {
  type AskUserAnswer,
  CHIEF_MESSAGE_MERGED,
  CHIEF_MESSAGE_READ,
  globalCoordinatorThread,
  liveQuickReplies,
  NOTHING_TO_STOP,
  type TranscriptRow,
  transcriptRowSchema,
} from '@cairn/shared';
import { chiefDefault } from '@fixtures/chief.js';
import { replaceEqualDeep, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type Location, useLocation, useNavigate } from 'react-router';
import { activityStore } from '../api/activity.js';
import { ApiError } from '../api/client.js';
import { useConnected } from '../api/connection-state.js';
import { isCoordinatorNotReady, toastCoordinatorNotReady } from '../api/coordinator-not-ready.js';
import {
  keepNewestMessagesPage,
  useApiMutations,
  useChief,
  useChiefThreadById,
  useChiefThreads,
  useConversationMessages,
  useNotifications,
  useProjects,
  useSession,
  useWarmConversationMessages,
} from '../api/hooks.js';
import { liveTextStore, liveThinkingStore } from '../api/live-thinking.js';
import { mapChief } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useConversationStream } from '../api/sse.js';
import { MESSAGE_PARAM } from '../board/message-jump.js';
import { THREAD_PARAM } from '../board/thread-copy.js';
import { toast, toastError } from '../components/ui/toaster.js';
import { blockDemoWrite, DEMO_MODE } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import type { EarlierPages } from '../oar/virtuoso-stream.js';
import { settingsHref } from '../settings/settings-href.js';
import type { ChiefContent, ChiefStreamItem, FixtureSet } from '../types/records.js';
import { isApprovalRequest } from './approval-card-model.js';
import { type CoordinatorLoad, coordinatorLoad } from './coordinator-load.js';
import {
  chiefOutbox,
  failedOutboxForChannel,
  keepSentKeys,
  type OutboxEntry,
  reportedByOutbox,
  type UnsentSends,
  unlandedItems,
} from './outbox.js';
import {
  questionActionThread,
  questionDraftKey,
  questionDraftStore,
  questionSubmitStore,
} from './question-drafts.js';
import { questionState } from './question-state.js';
import { chiefRouteTarget } from './route-target.js';

export interface ChiefChannelState {
  projectId: string | null;
  projectName: string | null;
  threadArchived: boolean;
  projectArchived: boolean;
  missing: boolean;
  loading: boolean;
}

export interface ChiefSurface {
  load: CoordinatorLoad;
  earlier?: EarlierPages;
  retry: () => void;
  chiefData: ChiefContent;
  chiefUnread: number;
  chiefBusy: boolean;
  chiefFresh: boolean;
  channel?: ChiefChannelState;
  onBackToCoordinator?: () => void;
  onSend?: (
    text: string,
    projectId: string | null,
    designCommentIds?: readonly string[],
  ) => void | Promise<void>;
  onRetryTurn?: () => void | Promise<unknown>;
  onAnswerQuestion?: (input: {
    requestId: string;
    answers: AskUserAnswer[];
    threadId?: string;
  }) => void;
  onCancelQuestion?: (requestId: string, threadId?: string) => Promise<void>;
  onWithdraw?: (messageId: string) => Promise<void>;
  unsent?: UnsentSends;
  onStop?: () => void;
  knownMessageIds?: ReadonlySet<string>;
}

export interface ChiefDeepLink {
  threadId: string | null;
  onConsumed: (resolvedProjectId?: string | null) => void;
}

export type ChiefActionErrorKind = 'answer' | 'cancel' | 'retry';

export type ChiefActionErrorResolution =
  | { kind: 'not-ready'; title: string; hint: string; inline: string }
  | { kind: 'specific'; title: string; inline: string };

export function chiefActionErrorCopy(
  error: unknown,
  action: ChiefActionErrorKind,
  requestId?: string,
): ChiefActionErrorResolution | null {
  if (isCoordinatorNotReady(error)) {
    return {
      kind: 'not-ready',
      title: 'Coordinator 暂无可用模型',
      hint: '请先在设置里配置模型来源后再重试。',
      inline: 'Coordinator 暂无可用模型，请先在设置里配置模型来源。',
    };
  }
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const message = error.message;
  if (action === 'answer' || action === 'cancel') {
    const approval = requestId !== undefined && isApprovalRequest(requestId);
    if (approval && /expired|已过期/i.test(message)) {
      return {
        kind: 'specific',
        title: '这条审批已过期，未能执行。',
        inline: '这条审批已过期，未能执行。',
      };
    }
    if (approval && /not pending|already /i.test(message)) {
      return {
        kind: 'specific',
        title: '这条审批已处理或已过期。',
        inline: '这条审批已处理或已过期。',
      };
    }
    if (/already (?:answered|cancelled)/i.test(message)) {
      return {
        kind: 'specific',
        title: '这条提问已结束，无需重复提交。',
        inline: '这条提问已结束，无需重复提交。',
      };
    }
  }
  if (action === 'retry' && /in flight|回合中/i.test(message)) {
    return {
      kind: 'specific',
      title: 'Coordinator 正在运行，请停止后再重试。',
      inline: 'Coordinator 正在运行，请停止后再重试。',
    };
  }
  return null;
}

function placeOf(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete('chief');
  params.delete(THREAD_PARAM);
  params.delete(MESSAGE_PARAM);
  return `${pathname}?${params.toString()}`;
}

export function applyLiveTextToChiefStream(
  baseStream: readonly ChiefStreamItem[],
  liveText: string,
  preSteerUserIds?: ReadonlySet<string>,
): ChiefStreamItem[] {
  if (liveText === '') return [...baseStream];
  const idx = baseStream.findLastIndex(
    (item) => item.kind === 'streaming' && item.blocked !== true,
  );
  if (idx < 0) {
    return [...baseStream, { kind: 'streaming' as const, label: '正在回复…', text: liveText }];
  }
  let steerStart = idx;
  while (steerStart > 0) {
    const prev = baseStream[steerStart - 1];
    if (
      prev?.kind === 'user' &&
      prev.pending === 'steering' &&
      prev.id !== undefined &&
      preSteerUserIds?.has(prev.id) === true
    ) {
      steerStart -= 1;
      continue;
    }
    break;
  }
  if (steerStart < idx) {
    return [
      ...baseStream.slice(0, steerStart),
      {
        kind: 'robot' as const,
        id: 'live-pre-steer-text',
        markdown: liveText,
        seconds: '',
      },
      ...baseStream.slice(steerStart),
    ];
  }
  return baseStream.map((item, i) =>
    i === idx && item.kind === 'streaming' ? { ...item, text: liveText } : item,
  );
}

export function applyOptimisticChiefSend(
  chief: ChiefContent,
  stream: ChiefStreamItem[],
  options: {
    connected: boolean;
    bound: boolean;
    hasOutage: boolean;
    sendInFlight: boolean;
    unlanded: readonly ChiefStreamItem[];
  },
): ChiefContent {
  const blocked =
    chief.waitingRerun === true ||
    chief.waitingTurn !== undefined ||
    stream.some(
      (item) =>
        item.kind === 'streaming' && (item.blocked === true || item.queueWait !== undefined),
    );
  const optimisticWorking =
    options.connected &&
    options.bound &&
    !options.hasOutage &&
    !blocked &&
    (options.sendInFlight ||
      options.unlanded.some((item) => item.kind === 'user' && item.delivery === 'sending'));
  if (!optimisticWorking) return { ...chief, stream };
  const next: ChiefContent = { ...chief, running: true, stream };
  delete next.noRunningTurn;
  return next;
}

export function appendOptimisticChiefStream(
  stream: readonly ChiefStreamItem[],
  unlanded: readonly ChiefStreamItem[],
  options: {
    connected: boolean;
    bound: boolean;
    hasOutage: boolean;
    sendInFlight?: boolean;
    blocked?: boolean;
  },
): ChiefStreamItem[] {
  const combined = [...stream, ...unlanded];
  if (!options.connected || !options.bound || options.hasOutage || options.blocked === true)
    return combined;
  const sending =
    options.sendInFlight === true ||
    unlanded.some((item) => item.kind === 'user' && item.delivery === 'sending');
  if (!sending || combined.some((item) => item.kind === 'streaming')) return combined;
  return [...combined, { kind: 'streaming', label: '处理中…' }];
}

export function useChiefSurface(
  fixture: FixtureSet,
  deepLink: ChiefDeepLink,
  location?: Pick<Location, 'pathname' | 'search' | 'hash' | 'state' | 'key'>,
): ChiefSurface {
  const { live, teamId } = useLiveData();
  const connected = useConnected();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const { t } = useI18n();
  const chiefThreadsQ = useChiefThreads(teamId, live);
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const notificationsQ = useNotifications(teamId, live);
  const userId = useSession(live).data?.id;
  const mutations = useApiMutations(teamId);

  const routerLocation = useLocation();
  const { pathname, search } = location ?? routerLocation;
  const activeFixture = fixture;
  const chief = activeFixture.chief;
  const place = placeOf(pathname, search);
  const livePlace = placeOf(routerLocation.pathname, routerLocation.search);
  const [pinned, setPinned] = useState<{ threadId: string; place: string } | null>(null);
  const [deepMissing, setDeepMissing] = useState<{ threadId: string; place: string } | null>(null);
  const pinnedId = pinned?.place === place && pinned.place === livePlace ? pinned.threadId : null;
  const missingId =
    deepMissing?.place === place && deepMissing.place === livePlace ? deepMissing.threadId : null;
  useEffect(() => {
    if (pinned !== null && (pinned.place !== place || pinned.place !== livePlace)) setPinned(null);
    if (deepMissing !== null && (deepMissing.place !== place || deepMissing.place !== livePlace))
      setDeepMissing(null);
  }, [pinned, deepMissing, place, livePlace]);
  const liveThreads = chiefThreadsQ.data ?? [];
  const channel = new URLSearchParams(search).get('project');
  const channelProject = projectsQ.data?.find((row) => row.id === channel);
  const channelProjectArchived = channelProject?.archivedAt != null;
  const channelThread =
    channel === null ? null : (liveThreads.find((thread) => thread.projectId === channel) ?? null);
  const openChannelAsync = mutations.chiefOpenChannel.mutateAsync;
  const openedChannels = useRef(new Set<string>());
  const openChannel = useCallback(
    (projectId: string) => {
      openedChannels.current.add(projectId);
      openChannelAsync(projectId).catch(() => openedChannels.current.delete(projectId));
    },
    [openChannelAsync],
  );
  const channelMissing =
    live &&
    channel !== null &&
    chiefThreadsQ.isSuccess &&
    channelThread === null &&
    channelProject !== undefined &&
    !channelProjectArchived;
  useEffect(() => {
    if (!channelMissing || channel === null || openedChannels.current.has(channel)) return;
    openChannel(channel);
  }, [channelMissing, channel, openChannel]);
  const channelOpenError =
    mutations.chiefOpenChannel.isError && mutations.chiefOpenChannel.variables === channel;
  const deepLinkId = deepLink.threadId;
  const onDeepLinkConsumed = deepLink.onConsumed;
  const deepLinkInList =
    deepLinkId !== null && liveThreads.some((thread) => thread.id === deepLinkId);
  const pendingDeepId =
    live && channel === null && deepLinkId !== null && chiefThreadsQ.isSuccess && !deepLinkInList
      ? deepLinkId
      : null;
  const pendingDeepQ = useChiefThreadById(teamId, live ? pendingDeepId : null);
  const deepStatus = pendingDeepQ.error instanceof ApiError ? pendingDeepQ.error.status : null;
  const resolvedDeepLinkProjectId = useCallback(
    (thread: { projectId?: string | null; archived?: boolean } | null | undefined) => {
      const pid = thread?.projectId ?? null;
      if (pid === null || thread?.archived === true) return null;
      const proj = projectsQ.data?.find((row) => row.id === pid);
      if (proj?.archivedAt != null) return null;
      return pid;
    },
    [projectsQ.data],
  );
  useEffect(() => {
    if (!live || deepLinkId === null || !chiefThreadsQ.isSuccess) return;
    if (channel !== null) {
      onDeepLinkConsumed(channel);
      return;
    }
    const matched = liveThreads.find((thread) => thread.id === deepLinkId);
    if (matched !== undefined) {
      setPinned({ threadId: deepLinkId, place });
      setDeepMissing(null);
      onDeepLinkConsumed(resolvedDeepLinkProjectId(matched));
    }
  }, [
    live,
    deepLinkId,
    channel,
    chiefThreadsQ.isSuccess,
    liveThreads,
    place,
    onDeepLinkConsumed,
    resolvedDeepLinkProjectId,
  ]);
  useEffect(() => {
    if (pendingDeepId === null) return;
    if (pendingDeepQ.isSuccess) {
      setPinned({ threadId: pendingDeepId, place });
      setDeepMissing(null);
      onDeepLinkConsumed(resolvedDeepLinkProjectId(pendingDeepQ.data));
      return;
    }
    if (pendingDeepQ.isError && deepStatus === 404) {
      setDeepMissing({ threadId: pendingDeepId, place });
      onDeepLinkConsumed();
    }
  }, [
    pendingDeepId,
    pendingDeepQ.isSuccess,
    pendingDeepQ.data,
    pendingDeepQ.isError,
    deepStatus,
    place,
    onDeepLinkConsumed,
    resolvedDeepLinkProjectId,
  ]);
  const pinnedInList =
    pinnedId === null ? undefined : liveThreads.find((thread) => thread.id === pinnedId);
  const pinnedThreadQ = useChiefThreadById(
    teamId,
    live && pinnedId !== null && pinnedInList === undefined ? pinnedId : null,
  );
  const pinnedThread = pinnedInList ?? pinnedThreadQ.data ?? null;
  const pinnedStatus = pinnedThreadQ.error instanceof ApiError ? pinnedThreadQ.error.status : null;
  const pinnedMissing =
    missingId !== null || (pinnedId !== null && pinnedThread === null && pinnedStatus === 404);
  const pinnedError =
    (pendingDeepId !== null && pendingDeepQ.isError && deepStatus !== null && deepStatus !== 404) ||
    (pinnedId !== null &&
      pinnedThread === null &&
      pinnedThreadQ.isError &&
      pinnedStatus !== null &&
      pinnedStatus !== 404);
  const routeTarget = chiefRouteTarget({
    live,
    channelId: channel,
    channelThread,
    channelProjectArchived,
    channelOpening: channelMissing && !channelOpenError,
    channelOpenFailed: channelMissing && channelOpenError,
    channelProjectMissing:
      channel !== null &&
      chiefThreadsQ.isSuccess &&
      projectsQ.isSuccess &&
      channelThread === null &&
      channelProject === undefined,
    pinnedThread: pinnedThread !== null && pinnedThread.id === pinnedId ? pinnedThread : null,
    pinnedPending:
      (pendingDeepId !== null && !pendingDeepQ.isError) ||
      (pinnedId !== null && pinnedThread === null && !pinnedMissing && !pinnedError),
    pinnedMissing,
  });
  const globalThread = globalCoordinatorThread(liveThreads);
  const activeThread = !live
    ? null
    : routeTarget.kind === 'channel'
      ? channel !== null
        ? channelThread
        : pinnedThread
      : routeTarget.kind === 'main'
        ? globalThread
        : null;
  const channelProjectId =
    routeTarget.kind === 'channel' || routeTarget.kind === 'channel-archived'
      ? routeTarget.projectId
      : null;
  const channelProjectRow =
    channelProjectId === null
      ? undefined
      : projectsQ.data?.find((row) => row.id === channelProjectId);
  const channelProjectName =
    channelProjectRow?.name ?? (channelProjectId !== null ? (activeThread?.title ?? null) : null);
  const channelThreadArchived = routeTarget.kind === 'channel' ? routeTarget.archived : false;
  const channelProjectArchivedFlag =
    routeTarget.kind === 'channel-archived' ? true : channelProjectRow?.archivedAt != null;
  const channelMissingFlag = routeTarget.kind === 'missing';
  const channelLoadingFlag = routeTarget.kind === 'pending';
  const channelActiveFlag = live && routeTarget.kind !== 'main';
  const chiefChannel: ChiefChannelState | undefined = useMemo(
    () =>
      channelActiveFlag
        ? {
            projectId: channelProjectId,
            projectName: channelProjectName,
            threadArchived: channelThreadArchived,
            projectArchived: channelProjectArchivedFlag,
            missing: channelMissingFlag,
            loading: channelLoadingFlag,
          }
        : undefined,
    [
      channelActiveFlag,
      channelProjectId,
      channelProjectName,
      channelThreadArchived,
      channelProjectArchivedFlag,
      channelMissingFlag,
      channelLoadingFlag,
    ],
  );
  const prevChannelRef = useRef(channel);
  const { query: chiefMessagesQ, messages: loadedChiefMessages } = useConversationMessages(
    live ? (activeThread?.id ?? null) : null,
    live,
  );
  const hasMultiplePages = (chiefMessagesQ.data?.pages.length ?? 0) > 1;
  const newestPageOnly = channel === null && prevChannelRef.current !== null && hasMultiplePages;
  const newestPage = chiefMessagesQ.data?.pages[0];
  const chiefMessages = useMemo(
    () => (newestPageOnly ? (newestPage?.messages ?? []) : loadedChiefMessages),
    [newestPageOnly, newestPage, loadedChiefMessages],
  );
  const queryClient = useQueryClient();
  const activeThreadId = live ? (activeThread?.id ?? null) : null;
  const chiefQ = useChief(teamId, live, channelThread?.id ?? null);
  useWarmConversationMessages(
    live ? liveThreads.map((thread) => thread.id) : [],
    live && channel !== null ? (globalCoordinatorThread(liveThreads)?.id ?? null) : null,
    activeThreadId,
    3,
  );
  useEffect(() => {
    const prev = prevChannelRef.current;
    prevChannelRef.current = channel;
    if (channel === null && prev !== null && activeThreadId !== null) {
      void keepNewestMessagesPage(queryClient, activeThreadId);
    }
  }, [channel, activeThreadId, queryClient]);
  const streamHandlers = useMemo(
    () => ({
      onMessage: (row: TranscriptRow, clientMessageId?: string) => {
        if (row.role === 'user' && clientMessageId !== undefined)
          chiefOutbox.land(clientMessageId, row.id);
      },
    }),
    [],
  );
  useConversationStream(live ? (activeThread?.id ?? undefined) : undefined, live, streamHandlers);
  const knownChiefIds = useMemo(() => new Set(chiefMessages.map((m) => m.id)), [chiefMessages]);
  const knownClientIds = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of chiefMessages) {
      if (m.role === 'user' && m.clientMessageId != null) map.set(m.clientMessageId, m.id);
    }
    return map;
  }, [chiefMessages]);
  const preSteerUserIds = useSyncExternalStore(liveTextStore.subscribe, () =>
    activeThreadId !== null ? liveTextStore.preSteerUserIds(activeThreadId) : undefined,
  );
  const preSteerLiveText = useSyncExternalStore(liveTextStore.subscribe, () => {
    if (activeThreadId === null) return '';
    const ids = liveTextStore.preSteerUserIds(activeThreadId);
    if (ids === undefined || ids.size === 0) return '';
    return liveTextStore.getVisible(activeThreadId, knownChiefIds);
  });
  useEffect(() => {
    if (activeThreadId !== null) {
      liveThinkingStore.prune(activeThreadId, knownChiefIds);
      liveTextStore.prune(activeThreadId, knownChiefIds);
    }
  }, [activeThreadId, knownChiefIds]);
  const activityStepId = useSyncExternalStore(
    activityStore.subscribe,
    () => (activeThreadId !== null ? (activityStore.get(activeThreadId)?.stepId ?? null) : null),
    () => null,
  );
  const hasEarlier = chiefMessagesQ.hasNextPage;
  const mappedThreads = useMemo(
    () =>
      pinnedThread !== null && !liveThreads.some((thread) => thread.id === pinnedThread.id)
        ? [...liveThreads, pinnedThread]
        : liveThreads,
    [liveThreads, pinnedThread],
  );
  const liveChief = useMemo(() => {
    if (!live || !chiefQ.data) return null;
    const mapped = mapChief(chiefQ.data, {
      threads: mappedThreads,
      activeThreadId: activeThread?.id ?? null,
      messages: chiefMessages,
      liveThinking: '',
      activity: null,
      hasEarlier,
    });
    const stream =
      preSteerLiveText !== ''
        ? applyLiveTextToChiefStream(mapped.stream ?? [], preSteerLiveText, preSteerUserIds)
        : mapped.stream;
    const quickReplies =
      activeThread !== null && activeThread.activeRun != null && activityStepId !== null
        ? liveQuickReplies(chiefMessages, {
            running: true,
            runningStepId: activityStepId,
          })
        : mapped.quickReplies;
    return {
      ...mapped,
      ...(stream !== mapped.stream ? { stream } : {}),
      ...(quickReplies !== undefined && quickReplies.length > 0 ? { quickReplies } : {}),
      hasEarlier,
    };
  }, [
    live,
    chiefQ.data,
    mappedThreads,
    activeThread,
    chiefMessages,
    hasEarlier,
    activityStepId,
    preSteerLiveText,
    preSteerUserIds,
  ]);
  const outbox = useSyncExternalStore(chiefOutbox.subscribe, chiefOutbox.entries);
  const globalThreadId = live ? (globalCoordinatorThread(liveThreads)?.id ?? null) : null;
  useEffect(() => {
    if (!live) return;
    if (knownClientIds.size > 0) chiefOutbox.landKnown(knownClientIds);
    chiefOutbox.settle(activeThreadId, knownChiefIds);
  }, [live, outbox, activeThreadId, knownChiefIds, knownClientIds]);
  const [settledSendData, setSettledSendData] = useState<unknown>(undefined);
  const settledSendWaiting =
    live &&
    mutations.chiefSend.isSuccess &&
    mutations.chiefSend.data !== settledSendData &&
    mutations.chiefSend.data.thread.id === activeThreadId &&
    mutations.chiefSend.data.thread.activeRun == null &&
    (chiefThreadsQ.isFetching || (chiefThreadsQ.isStale && !chiefThreadsQ.isError));
  useEffect(() => {
    if (
      mutations.chiefSend.isSuccess &&
      mutations.chiefSend.data !== settledSendData &&
      !(chiefThreadsQ.isFetching || (chiefThreadsQ.isStale && !chiefThreadsQ.isError))
    ) {
      setSettledSendData(mutations.chiefSend.data);
    }
  }, [
    mutations.chiefSend.isSuccess,
    mutations.chiefSend.data,
    settledSendData,
    chiefThreadsQ.isFetching,
    chiefThreadsQ.isStale,
    chiefThreadsQ.isError,
  ]);
  const pendingSendTarget = mutations.chiefSend.isPending
    ? mutations.chiefSend.variables
    : undefined;
  const sendInFlight =
    settledSendWaiting ||
    (pendingSendTarget !== undefined &&
      (pendingSendTarget.threadId !== null
        ? pendingSendTarget.threadId === activeThreadId
        : (pendingSendTarget.projectId ?? null) === channel ||
          (activeThreadId !== null &&
            activeThreadId === globalThreadId &&
            (pendingSendTarget.projectId ?? null) === null)));
  const liveChiefWithUnsent = useMemo(() => {
    if (liveChief === null) return null;
    const unlanded = unlandedItems(
      outbox,
      activeThreadId,
      knownChiefIds,
      globalThreadId,
      channel,
      knownClientIds,
    );
    const bound = liveChief.bound !== false;
    const hasOutage = liveChief.outage != null;
    const existingStream = keepSentKeys(liveChief.stream ?? [], chiefOutbox);
    const blocked =
      liveChief.waitingRerun === true ||
      liveChief.waitingTurn !== undefined ||
      existingStream.some(
        (item) =>
          item.kind === 'streaming' && (item.blocked === true || item.queueWait !== undefined),
      );
    const stream = appendOptimisticChiefStream(existingStream, unlanded, {
      connected,
      bound,
      hasOutage,
      sendInFlight,
      blocked,
    });
    return applyOptimisticChiefSend(liveChief, stream, {
      connected,
      bound,
      hasOutage,
      sendInFlight,
      unlanded,
    });
  }, [
    liveChief,
    outbox,
    activeThreadId,
    knownChiefIds,
    knownClientIds,
    globalThreadId,
    channel,
    connected,
    sendInFlight,
  ]);
  const { fetchNextPage, isFetchingNextPage, isFetchNextPageError } = chiefMessagesQ;
  const loadEarlier = useCallback(() => {
    void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage]);
  const earlier: EarlierPages | undefined = useMemo(
    () =>
      live
        ? {
            loading: isFetchingNextPage || newestPageOnly,
            failed: isFetchNextPageError,
            onLoad: loadEarlier,
          }
        : undefined,
    [live, isFetchingNextPage, newestPageOnly, isFetchNextPageError, loadEarlier],
  );

  const fixtureChief = chief ?? chiefDefault;
  const fixtureChannel = channel === null ? null : activeFixture.chiefChannels?.[channel];
  const fixtureData = useMemo(
    () =>
      channel === null
        ? fixtureChief
        : (fixtureChannel ?? { ...fixtureChief, stream: [], streamAt: [], hasEarlier: false }),
    [channel, fixtureChief, fixtureChannel],
  );
  const freshChiefData = live ? (liveChiefWithUnsent ?? chiefDefault) : fixtureData;
  const sharedStreamRef = useRef(freshChiefData.stream);
  const sharedThreadIdRef = useRef(activeThreadId);
  const sharedStream =
    sharedThreadIdRef.current === activeThreadId
      ? replaceEqualDeep(sharedStreamRef.current, freshChiefData.stream)
      : freshChiefData.stream;
  useLayoutEffect(() => {
    sharedStreamRef.current = sharedStream;
    sharedThreadIdRef.current = activeThreadId;
  });
  const chiefData = useMemo(
    () =>
      sharedStream === freshChiefData.stream
        ? freshChiefData
        : { ...freshChiefData, stream: sharedStream },
    [freshChiefData, sharedStream],
  );
  const liveUnread = live
    ? (notificationsQ.data?.unreadThreadIds ?? []).filter((id) => id.startsWith('chief-')).length
    : 0;
  const chiefUnread = live ? liveUnread : (activeFixture.chiefUnread ?? 0);
  const chiefBusy = live
    ? liveThreads.some((thread) => thread.activeRun != null)
    : activeFixture.chiefBusy === true;
  const chiefFresh =
    !live ||
    activeThread === null ||
    (activeThread.activeRun == null &&
      activeThread.lastTurnAt == null &&
      !chiefMessagesQ.isPending);

  const reportChiefActionError = (
    error: unknown,
    action: ChiefActionErrorKind,
    fallbackTitle: string,
    requestId?: string,
  ): string => {
    const resolved = chiefActionErrorCopy(error, action, requestId);
    if (resolved?.kind === 'not-ready') {
      toastCoordinatorNotReady(t(resolved.title), t(resolved.hint), error);
      return t(resolved.inline);
    }
    if (resolved?.kind === 'specific') {
      markErrorSurfaced(error);
      toast.error(t(resolved.title));
      return t(resolved.inline);
    }
    toastError(t(fallbackTitle), error);
    return t(fallbackTitle);
  };
  const deliver = (entry: OutboxEntry, signal?: AbortSignal) =>
    mutations.chiefSend
      .mutateAsync({
        threadId: entry.threadId,
        content: entry.text,
        projectId: entry.projectId,
        clientMessageId: entry.key,
        ...(entry.designCommentIds !== undefined
          ? { designCommentIds: entry.designCommentIds }
          : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      .then(
        (result) => ({
          threadId: result.thread.id,
          messageId: transcriptRowSchema.safeParse(result.message).data?.id ?? null,
        }),
        reportedByOutbox,
      );
  const sendFailed = (_entry: OutboxEntry, error: unknown) => {
    if (error instanceof ApiError && error.status === 409 && /is archived/.test(error.message)) {
      void queryClient.invalidateQueries({ queryKey: ['projects', teamId] });
      void queryClient.invalidateQueries({ queryKey: ['chiefThreads', teamId] });
      toastError(t('这个项目已归档，消息没有发出。取消归档后再发送。'), null);
      return;
    }
    if (isCoordinatorNotReady(error))
      toastCoordinatorNotReady(
        t('Coordinator 还不能回答'),
        t('先接入模型来源，再发一次。'),
        error,
        {
          label: t('接入模型来源'),
          onClick: () => navigateRef.current(settingsHref('routing')),
        },
      );
  };
  const outboxScope = userId !== undefined && teamId !== undefined ? `${userId}/${teamId}` : null;
  const resumeRef = useRef({ deliver, sendFailed });
  resumeRef.current = { deliver, sendFailed };
  useEffect(() => {
    if (live && outboxScope !== null)
      void chiefOutbox.resume(
        outboxScope,
        (entry, signal) => resumeRef.current.deliver(entry, signal),
        {
          onFailed: (entry, error) => resumeRef.current.sendFailed(entry, error),
        },
      );
  }, [live, outboxScope]);
  const unsent = useMemo<UnsentSends | undefined>(
    () =>
      live
        ? {
            failed: failedOutboxForChannel(outbox, activeThreadId, channel),
            retry: chiefOutbox.retry,
            discard: (outboxKey) => chiefOutbox.discard(outboxKey)?.text ?? null,
          }
        : undefined,
    [live, outbox, activeThreadId, channel],
  );
  const wasReadyRef = useRef(false);
  const baseLoad: CoordinatorLoad = live
    ? coordinatorLoad({
        chief: chiefQ,
        coordinator: chiefThreadsQ,
        messages: chiefMessagesQ,
        hasThread: activeThread !== null,
        wasReady: wasReadyRef.current,
      })
    : 'ready';
  const load: CoordinatorLoad =
    pinnedError || routeTarget.kind === 'failed'
      ? 'error'
      : routeTarget.kind === 'pending'
        ? 'loading'
        : baseLoad;
  if (activeThread === null && chiefQ.isSuccess && chiefThreadsQ.isSuccess)
    wasReadyRef.current = true;
  else if (activeThread !== null && !chiefMessagesQ.isPending) wasReadyRef.current = false;

  const actionsRef = useRef({
    channelMissing,
    channel,
    openChannel,
    pendingDeepId,
    pendingDeepQ,
    pinnedId,
    pinnedThread,
    pinnedThreadQ,
    chiefQ,
    chiefThreadsQ,
    activeThread,
    chiefMessagesQ,
    navigate,
    pinnedThreadProjectId: pinnedThread?.projectId ?? null,
    chiefChannelMissing: chiefChannel?.missing === true,
    chiefChannelLoading: chiefChannel?.loading === true,
    outboxScope,
    deliver,
    sendFailed,
    teamId,
    mutations,
    reportChiefActionError,
    t,
  });
  actionsRef.current = {
    channelMissing,
    channel,
    openChannel,
    pendingDeepId,
    pendingDeepQ,
    pinnedId,
    pinnedThread,
    pinnedThreadQ,
    chiefQ,
    chiefThreadsQ,
    activeThread,
    chiefMessagesQ,
    navigate,
    pinnedThreadProjectId: pinnedThread?.projectId ?? null,
    chiefChannelMissing: chiefChannel?.missing === true,
    chiefChannelLoading: chiefChannel?.loading === true,
    outboxScope,
    deliver,
    sendFailed,
    teamId,
    mutations,
    reportChiefActionError,
    t,
  };

  const onRetryTurn = useMemo(
    () =>
      live
        ? () => {
            const cur = actionsRef.current;
            if (cur.activeThread === null) return;
            return cur.mutations.chiefRetryTurn.mutateAsync(
              { threadId: cur.activeThread.id },
              {
                onError: (e) =>
                  void cur.reportChiefActionError(e, 'retry', '重试失败，请稍后重试。'),
              },
            );
          }
        : undefined,
    [live],
  );
  const onAnswerQuestion = useMemo(
    () =>
      live
        ? (input: { requestId: string; answers: AskUserAnswer[]; threadId?: string }) => {
            const cur = actionsRef.current;
            const threadId = questionActionThread(input.threadId, cur.activeThread?.id ?? null);
            if (threadId === null) return;
            const key = questionDraftKey({
              teamId: cur.teamId ?? 'local',
              conversationId: threadId,
              requestId: input.requestId,
            });
            questionState.commit(input.requestId, input.answers);
            questionSubmitStore.patch(key, { submitting: true, error: null });
            cur.mutations.chiefAnswerQuestion.mutate(
              { threadId, requestId: input.requestId, answers: input.answers },
              {
                onSuccess: () => {
                  questionDraftStore.clear(key);
                  questionSubmitStore.clear(key);
                },
                onError: (e) => {
                  questionState.release(input.requestId);
                  const resolved = chiefActionErrorCopy(e, 'answer', input.requestId);
                  if (resolved?.kind === 'not-ready') {
                    questionSubmitStore.patch(key, {
                      submitting: false,
                      error: cur.t(resolved.inline),
                    });
                    toastCoordinatorNotReady(cur.t(resolved.title), cur.t(resolved.hint), e);
                    return;
                  }
                  if (resolved?.kind === 'specific') {
                    questionSubmitStore.patch(key, {
                      submitting: false,
                      error: cur.t(resolved.inline),
                    });
                    markErrorSurfaced(e);
                    toast.error(cur.t(resolved.title));
                    return;
                  }
                  questionSubmitStore.patch(key, {
                    submitting: false,
                    error: cur.t('提交回答失败，草稿已保留，请重试。'),
                  });
                  toastError(cur.t('提交回答失败，请重试。'), e);
                },
              },
            );
          }
        : undefined,
    [live],
  );
  const onCancelQuestion = useMemo(
    () =>
      live
        ? (requestId: string, threadId?: string) => {
            const cur = actionsRef.current;
            const id = questionActionThread(threadId, cur.activeThread?.id ?? null);
            if (id === null) return Promise.resolve();
            return cur.mutations.chiefCancelQuestion
              .mutateAsync({ threadId: id, requestId })
              .then(() => undefined)
              .catch((e) => {
                cur.reportChiefActionError(e, 'cancel', '取消提问失败，请重试。', requestId);
                throw e;
              });
          }
        : undefined,
    [live],
  );
  const onWithdraw = useMemo(
    () =>
      live
        ? (messageId: string) => {
            const cur = actionsRef.current;
            if (cur.activeThread === null) return Promise.resolve();
            return cur.mutations.chiefWithdraw
              .mutateAsync({ threadId: cur.activeThread.id, messageId })
              .then(() => undefined)
              .catch((error: unknown) => {
                const alreadyGone =
                  error instanceof ApiError &&
                  (error.status === 404 || error.reason === NOTHING_TO_STOP);
                const reason = error instanceof ApiError ? error.reason : undefined;
                if (reason === CHIEF_MESSAGE_READ)
                  toastError(cur.t('撤回失败，Coordinator 已经读到这条了。'), null);
                else if (reason === CHIEF_MESSAGE_MERGED) toastError(cur.t('撤回失败。'), error);
                else if (!alreadyGone) toastError(cur.t('撤回失败，请重试。'), error);
                throw error;
              });
          }
        : undefined,
    [live],
  );
  const onStop = useMemo(
    () =>
      live
        ? (messageId?: string) => {
            const cur = actionsRef.current;
            if (cur.activeThread === null) return;
            cur.mutations.chiefStop.mutate(
              { threadId: cur.activeThread.id, messageId },
              { onError: (e) => toastError(cur.t('停止失败，请重试。'), e) },
            );
          }
        : DEMO_MODE
          ? () => {
              blockDemoWrite();
            }
          : () => {},
    [live],
  );
  const onSend = useMemo(
    () =>
      live
        ? (text: string, projectId: string | null, designCommentIds?: readonly string[]) => {
            const cur = actionsRef.current;
            const namedChannel = cur.channel !== null || cur.pinnedThreadProjectId !== null;
            if (
              cur.chiefChannelMissing ||
              cur.chiefChannelLoading ||
              (namedChannel && cur.activeThread === null)
            ) {
              toast.error(cur.t('这个对话现在不能发消息。'));
              const refusal = new Error('Channel is not available');
              markErrorSurfaced(refusal);
              return Promise.reject(refusal);
            }
            chiefOutbox.enqueue(
              {
                scope: cur.outboxScope,
                threadId: cur.activeThread?.id ?? null,
                projectId,
                text,
                ...(designCommentIds !== undefined && designCommentIds.length > 0
                  ? { designCommentIds }
                  : {}),
              },
              cur.deliver,
              { onFailed: cur.sendFailed },
            );
            return undefined;
          }
        : DEMO_MODE
          ? () => {
              blockDemoWrite();
            }
          : undefined,
    [live],
  );
  const retry = useCallback(() => {
    const cur = actionsRef.current;
    if (cur.channelMissing && cur.channel !== null) cur.openChannel(cur.channel);
    if (cur.pendingDeepId !== null) void cur.pendingDeepQ.refetch();
    if (cur.pinnedId !== null && cur.pinnedThread === null) void cur.pinnedThreadQ.refetch();
    void cur.chiefQ.refetch();
    void cur.chiefThreadsQ.refetch();
    if (cur.activeThread !== null) void cur.chiefMessagesQ.refetch();
  }, []);
  const onBackToCoordinator = useCallback(() => {
    setPinned(null);
    setDeepMissing(null);
    actionsRef.current.navigate('/app');
  }, []);

  return useMemo<ChiefSurface>(
    () => ({
      load,
      earlier,
      retry,
      chiefData,
      chiefUnread,
      chiefBusy,
      chiefFresh,
      ...(chiefChannel !== undefined ? { channel: chiefChannel } : {}),
      onBackToCoordinator,
      onSend,
      onRetryTurn,
      onAnswerQuestion,
      onCancelQuestion,
      onWithdraw,
      ...(unsent !== undefined ? { unsent } : {}),
      onStop,
      ...(live ? { knownMessageIds: knownChiefIds } : {}),
    }),
    [
      load,
      earlier,
      retry,
      chiefData,
      chiefUnread,
      chiefBusy,
      chiefFresh,
      chiefChannel,
      onBackToCoordinator,
      onSend,
      onRetryTurn,
      onAnswerQuestion,
      onCancelQuestion,
      onWithdraw,
      unsent,
      onStop,
      live,
      knownChiefIds,
    ],
  );
}
