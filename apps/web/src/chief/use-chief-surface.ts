import {
  type AskUserAnswer,
  CHIEF_MESSAGE_MERGED,
  CHIEF_MESSAGE_READ,
  NOTHING_TO_STOP,
  type TranscriptRow,
  transcriptRowSchema,
} from '@cairn/shared';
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
import { useLocation, useNavigate } from 'react-router';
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
import type { EarlierPages } from '../components/chat/earlier-loader.js';
import { toast, toastError } from '../components/ui/toaster.js';
import { blockDemoWrite, DEMO_MODE } from '../demo/demo-gate.js';
import { chiefDefault } from '../fixtures/chief.js';
import type { ChiefContent, ChiefStreamItem, FixtureSet } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { settingsHref } from '../settings/settings-href.js';
import { isApprovalRequest } from './approval-card-model.js';
import {
  type CoordinatorLoad,
  coordinatorLoad,
  globalCoordinatorThread,
} from './coordinator-load.js';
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
  onRewind?: (messageId: string) => void | Promise<unknown>;
  onRetryGreeting?: () => void;
  onAnswerQuestion?: (input: {
    requestId: string;
    answers: AskUserAnswer[];
    threadId?: string;
  }) => void;
  onCancelQuestion?: (requestId: string, threadId?: string) => Promise<void>;
  onWithdraw?: (messageId: string) => Promise<void>;
  unsent?: UnsentSends;
  onStop?: () => void;
}

export interface ChiefDeepLink {
  threadId: string | null;
  onConsumed: () => void;
}

export type ChiefActionErrorKind = 'answer' | 'cancel' | 'rewind' | 'retry-greeting';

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
  if (action === 'rewind' && /in flight|回合中/i.test(message)) {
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

export function appendOptimisticChiefStream(
  stream: readonly ChiefStreamItem[],
  unlanded: readonly ChiefStreamItem[],
  options: { connected: boolean; bound: boolean; hasOutage: boolean; sendInFlight?: boolean },
): ChiefStreamItem[] {
  const combined = [...stream, ...unlanded];
  if (!options.connected || !options.bound || options.hasOutage) return combined;
  const sending =
    options.sendInFlight === true ||
    unlanded.some((item) => item.kind === 'user' && item.delivery === 'sending');
  if (!sending || combined.some((item) => item.kind === 'streaming')) return combined;
  return [...combined, { kind: 'streaming', label: '处理中…' }];
}

export function useChiefSurface(fixture: FixtureSet, deepLink: ChiefDeepLink): ChiefSurface {
  const { live, teamId } = useLiveData();
  const connected = useConnected();
  const navigate = useNavigate();
  const { t } = useI18n();
  const chiefQ = useChief(teamId, live);
  const chiefThreadsQ = useChiefThreads(teamId, live);
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const notificationsQ = useNotifications(teamId, live);
  const userId = useSession(live).data?.id;
  const mutations = useApiMutations(teamId);

  const { pathname, search } = useLocation();
  const activeFixture = fixture;
  const chief = activeFixture.chief;
  const place = placeOf(pathname, search);
  const [pinned, setPinned] = useState<{ threadId: string; place: string } | null>(null);
  const [deepMissing, setDeepMissing] = useState<{ threadId: string; place: string } | null>(null);
  const pinnedId = pinned?.place === place ? pinned.threadId : null;
  const missingId = deepMissing?.place === place ? deepMissing.threadId : null;
  useEffect(() => {
    if (pinned !== null && pinned.place !== place) setPinned(null);
    if (deepMissing !== null && deepMissing.place !== place) setDeepMissing(null);
  }, [pinned, deepMissing, place]);
  const liveThreads = chiefThreadsQ.data ?? [];
  const channel = new URLSearchParams(search).get('project');
  const channelProject = projectsQ.data?.find((row) => row.id === channel);
  const channelProjectArchived = channelProject?.archivedAt != null;
  const channelThread =
    channel === null ? null : (liveThreads.find((thread) => thread.projectId === channel) ?? null);
  const openChannel = mutations.chiefOpenChannel.mutate;
  const openedChannels = useRef(new Set<string>());
  const channelMissing =
    live &&
    channel !== null &&
    chiefThreadsQ.isSuccess &&
    channelThread === null &&
    channelProject !== undefined &&
    !channelProjectArchived;
  useEffect(() => {
    if (!channelMissing || channel === null || openedChannels.current.has(channel)) return;
    openedChannels.current.add(channel);
    openChannel(channel);
  }, [channelMissing, channel, openChannel]);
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
  useEffect(() => {
    if (!live || deepLinkId === null || !chiefThreadsQ.isSuccess) return;
    if (channel !== null) {
      onDeepLinkConsumed();
      return;
    }
    if (deepLinkInList) {
      setPinned({ threadId: deepLinkId, place });
      setDeepMissing(null);
      onDeepLinkConsumed();
    }
  }, [
    live,
    deepLinkId,
    channel,
    chiefThreadsQ.isSuccess,
    deepLinkInList,
    place,
    onDeepLinkConsumed,
  ]);
  useEffect(() => {
    if (pendingDeepId === null) return;
    if (pendingDeepQ.isSuccess) {
      setPinned({ threadId: pendingDeepId, place });
      setDeepMissing(null);
      onDeepLinkConsumed();
      return;
    }
    if (pendingDeepQ.isError && deepStatus === 404) {
      setDeepMissing({ threadId: pendingDeepId, place });
      onDeepLinkConsumed();
    }
  }, [
    pendingDeepId,
    pendingDeepQ.isSuccess,
    pendingDeepQ.isError,
    deepStatus,
    place,
    onDeepLinkConsumed,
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
    channelOpening: channelMissing && !mutations.chiefOpenChannel.isError,
    channelOpenFailed:
      channelMissing && mutations.chiefOpenChannel.isError
        ? true
        : channel !== null &&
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
  const chiefChannel: ChiefChannelState | undefined =
    live && routeTarget.kind !== 'main'
      ? {
          projectId: channelProjectId,
          projectName:
            channelProjectRow?.name ??
            (channelProjectId !== null ? (activeThread?.title ?? null) : null),
          threadArchived: routeTarget.kind === 'channel' ? routeTarget.archived : false,
          projectArchived:
            routeTarget.kind === 'channel-archived' ? true : channelProjectRow?.archivedAt != null,
          missing: routeTarget.kind === 'missing',
          loading: routeTarget.kind === 'pending',
        }
      : undefined;
  const [shownChannel, setShownChannel] = useState(channel);
  const [newestPageOnly, setNewestPageOnly] = useState(false);
  const { query: chiefMessagesQ, messages: loadedChiefMessages } = useConversationMessages(
    live ? (activeThread?.id ?? null) : null,
    live,
  );
  if (shownChannel !== channel) {
    setShownChannel(channel);
    setNewestPageOnly(channel === null && (chiefMessagesQ.data?.pages.length ?? 0) > 1);
  }
  const newestPage = chiefMessagesQ.data?.pages[0];
  const chiefMessages = useMemo(
    () => (newestPageOnly ? (newestPage?.messages ?? []) : loadedChiefMessages),
    [newestPageOnly, newestPage, loadedChiefMessages],
  );
  const queryClient = useQueryClient();
  const activeThreadId = live ? (activeThread?.id ?? null) : null;
  useWarmConversationMessages(
    live ? liveThreads.map((thread) => thread.id) : [],
    live && channel !== null ? (globalCoordinatorThread(liveThreads)?.id ?? null) : null,
  );
  useEffect(() => {
    if (!newestPageOnly) return;
    const trimmed =
      activeThreadId === null
        ? Promise.resolve()
        : keepNewestMessagesPage(queryClient, activeThreadId);
    void trimmed.finally(() => setNewestPageOnly(false));
  }, [newestPageOnly, activeThreadId, queryClient]);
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
  const liveThinking = useSyncExternalStore(liveThinkingStore.subscribe, () =>
    activeThreadId !== null ? liveThinkingStore.getVisible(activeThreadId, knownChiefIds) : '',
  );
  const liveText = useSyncExternalStore(liveTextStore.subscribe, () =>
    activeThreadId !== null ? liveTextStore.getVisible(activeThreadId, knownChiefIds) : '',
  );
  useEffect(() => {
    if (activeThreadId !== null) {
      liveThinkingStore.prune(activeThreadId, knownChiefIds);
      liveTextStore.prune(activeThreadId, knownChiefIds);
    }
  }, [activeThreadId, knownChiefIds]);
  const activity = useSyncExternalStore(activityStore.subscribe, () =>
    activeThreadId !== null ? activityStore.get(activeThreadId) : null,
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
      liveThinking,
      activity,
      hasEarlier,
    });
    if (liveText === '') return { ...mapped, hasEarlier };
    const baseStream = mapped.stream ?? [];
    const idx = baseStream.findLastIndex(
      (item) => item.kind === 'streaming' && item.blocked !== true,
    );
    const stream =
      idx >= 0
        ? baseStream.map((item, i) =>
            i === idx && item.kind === 'streaming' ? { ...item, text: liveText } : item,
          )
        : [...baseStream, { kind: 'streaming' as const, label: '正在回复…', text: liveText }];
    return { ...mapped, stream, hasEarlier };
  }, [
    live,
    chiefQ.data,
    mappedThreads,
    activeThread,
    chiefMessages,
    hasEarlier,
    liveThinking,
    liveText,
    activity,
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
    return {
      ...liveChief,
      stream: appendOptimisticChiefStream(
        keepSentKeys(liveChief.stream ?? [], chiefOutbox),
        unlanded,
        {
          connected,
          bound: liveChief.bound !== false,
          hasOutage: liveChief.outage != null,
          sendInFlight,
        },
      ),
    };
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
    void fetchNextPage();
  }, [fetchNextPage]);
  const earlier: EarlierPages | undefined = live
    ? {
        loading: isFetchingNextPage || newestPageOnly,
        failed: isFetchNextPageError,
        onLoad: loadEarlier,
      }
    : undefined;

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
  const sharedStream = replaceEqualDeep(sharedStreamRef.current, freshChiefData.stream);
  useLayoutEffect(() => {
    sharedStreamRef.current = sharedStream;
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
    (activeThread.activeRun == null && activeThread.lastTurnAt == null);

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
  const retryGreetingStepId = activeThread?.retryGreetingStepId;
  const onRetryGreeting =
    live && activeThread !== null && retryGreetingStepId != null
      ? () => {
          if (mutations.chiefRetryGreeting.isPending) return;
          mutations.chiefRetryGreeting.mutate(
            { threadId: activeThread.id, stepId: retryGreetingStepId },
            {
              onError: (e) =>
                void reportChiefActionError(e, 'retry-greeting', '恢复失败，请重试。'),
            },
          );
        }
      : undefined;
  const onRewind = live
    ? (messageId: string) => {
        if (activeThread === null) return;
        return mutations.chiefRewind.mutateAsync(
          { threadId: activeThread.id, messageId },
          { onError: (e) => void reportChiefActionError(e, 'rewind', '重试失败，请稍后重试。') },
        );
      }
    : undefined;
  const onAnswerQuestion = live
    ? (input: { requestId: string; answers: AskUserAnswer[]; threadId?: string }) => {
        const threadId = questionActionThread(input.threadId, activeThread?.id ?? null);
        if (threadId === null) return;
        const key = questionDraftKey({
          teamId: teamId ?? 'local',
          conversationId: threadId,
          requestId: input.requestId,
        });
        questionState.commit(input.requestId);
        questionSubmitStore.patch(key, { submitting: true, error: null });
        mutations.chiefAnswerQuestion.mutate(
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
                questionSubmitStore.patch(key, { submitting: false, error: t(resolved.inline) });
                toastCoordinatorNotReady(t(resolved.title), t(resolved.hint), e);
                return;
              }
              if (resolved?.kind === 'specific') {
                questionSubmitStore.patch(key, { submitting: false, error: t(resolved.inline) });
                markErrorSurfaced(e);
                toast.error(t(resolved.title));
                return;
              }
              questionSubmitStore.patch(key, {
                submitting: false,
                error: t('提交回答失败，草稿已保留，请重试。'),
              });
              toastError(t('提交回答失败，请重试。'), e);
            },
          },
        );
      }
    : undefined;
  const onCancelQuestion = live
    ? (requestId: string, threadId?: string) => {
        const id = questionActionThread(threadId, activeThread?.id ?? null);
        if (id === null) return Promise.resolve();
        return mutations.chiefCancelQuestion
          .mutateAsync({ threadId: id, requestId })
          .then(() => undefined)
          .catch((e) => {
            reportChiefActionError(e, 'cancel', '取消提问失败，请重试。', requestId);
            throw e;
          });
      }
    : undefined;

  const onWithdraw = live
    ? (messageId: string) => {
        if (activeThread === null) return Promise.resolve();
        return mutations.chiefWithdraw
          .mutateAsync({ threadId: activeThread.id, messageId })
          .then(() => undefined)
          .catch((error: unknown) => {
            const alreadyGone =
              error instanceof ApiError &&
              (error.status === 404 || error.reason === NOTHING_TO_STOP);
            const reason = error instanceof ApiError ? error.reason : undefined;
            if (reason === CHIEF_MESSAGE_READ)
              toastError(t('撤回失败，Coordinator 已经读到这条了。'), null);
            else if (reason === CHIEF_MESSAGE_MERGED) toastError(t('撤回失败。'), error);
            else if (!alreadyGone) toastError(t('撤回失败，请重试。'), error);
            throw error;
          });
      }
    : undefined;
  const onStop = live
    ? (messageId?: string) => {
        if (activeThread === null) return;
        mutations.chiefStop.mutate(
          { threadId: activeThread.id, messageId },
          { onError: (e) => toastError(t('停止失败，请重试。'), e) },
        );
      }
    : undefined;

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
          onClick: () => navigate(settingsHref('routing')),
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
  const onSend = live
    ? (text: string, projectId: string | null, designCommentIds?: readonly string[]) => {
        const namedChannel = channel !== null || pinnedThread?.projectId != null;
        if (
          chiefChannel?.missing === true ||
          chiefChannel?.loading === true ||
          (namedChannel && activeThread === null)
        ) {
          toast.error(t('这个对话现在不能发消息。'));
          const refusal = new Error('Channel is not available');
          markErrorSurfaced(refusal);
          return Promise.reject(refusal);
        }
        chiefOutbox.enqueue(
          {
            scope: outboxScope,
            threadId: activeThread?.id ?? null,
            projectId,
            text,
            ...(designCommentIds !== undefined && designCommentIds.length > 0
              ? { designCommentIds }
              : {}),
          },
          deliver,
          { onFailed: sendFailed },
        );
        return undefined;
      }
    : DEMO_MODE
      ? () => {
          blockDemoWrite();
        }
      : undefined;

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
  const load: CoordinatorLoad = pinnedError
    ? 'error'
    : routeTarget.kind === 'pending'
      ? 'loading'
      : baseLoad;
  if (activeThread === null && chiefQ.isSuccess && chiefThreadsQ.isSuccess)
    wasReadyRef.current = true;
  else if (activeThread !== null && !chiefMessagesQ.isPending) wasReadyRef.current = false;
  const retry = () => {
    if (channelMissing && channel !== null) openChannel(channel);
    if (pendingDeepId !== null) void pendingDeepQ.refetch();
    if (pinnedId !== null && pinnedThread === null) void pinnedThreadQ.refetch();
    void chiefQ.refetch();
    void chiefThreadsQ.refetch();
    if (activeThread !== null) void chiefMessagesQ.refetch();
  };
  const onBackToCoordinator = () => {
    setPinned(null);
    setDeepMissing(null);
    navigate('/app');
  };

  return {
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
    onRewind,
    onRetryGreeting,
    onAnswerQuestion,
    onCancelQuestion,
    onWithdraw,
    ...(unsent !== undefined ? { unsent } : {}),
    onStop,
  };
}
