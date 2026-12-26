import { isReadyHostConfig, type SavedHostEntry } from "../../api/types";
import { getLocale, t } from "../../i18n";
import { joinWords } from "../../lib/task-standing";
import { SSE_EVENT_TYPES } from "../../../../../packages/shared/src/protocol/sse";
import { readFile, stat } from "fs/promises";
import { createLiveLink } from "../../lib/live-link";
import { isLoginExpired, needsModel, RequestError } from "../../lib/request-error";
import type { SignInWay } from "../../lib/sign-in";
import type { QuestionAnswer, SettledQuestion } from "../../lib/pending-question";
import { activityLabel } from "../../lib/trace-text";
import { showToast } from "../../lib/toast";
import { type DeepLinkAuthKind, type DeepLinkRoute, formatAuthDoneMessage, parseDeepLink, parseOAuthCallbackEvent } from "../../lib/deep-link";
import { deliverNativeNotification, extractNotificationDelivery, type NotificationDeliveryLike, type NotificationRecordLike, notificationTarget } from "../../lib/notification-banner";
import { clearHostCache, hostCacheKey, preserveBootstrapHydratedDetails, readCachedBootstrap, readCachedMessages, readSavedActiveView, reconcileActiveView, writeCachedBootstrap, writeCachedMessages, writeSavedActiveView } from "../../lib/offline-cache";
import { isOfflineRetryableError } from "../../lib/offline-outbox";
import { clearHostOutbox, enqueueOfflineMessage, flushOfflineOutboxForHost, hasPendingOutboxForScope, hydrateOfflineOutbox, setOutboxFlushedCallback } from "./outbox";
import { enqueueOptimisticMutation, flushMutationOutboxForHost, hydrateMutationOutbox, setMutationOutboxCallbacks } from "./mutation-outbox";
import type { CodeRequestAnswer } from "../../../../../packages/shared/src/protocol/code-request";
import type { ProjectCreateAnswer } from "../../../../../packages/shared/src/protocol/project-create-request";
import { batch, Notifications, Picker, signal, Storage } from "nsh";
import { pickAttachmentViaNativeBridge } from "../../mobile/phone-bridge";
import { isAvailable, Window } from "nsh/desktop";
import { answerChiefQuestion, answerCodeRequest, answerProjectCreateRequest, answerSecretRequest, cancelChiefQuestion, connectTeamStream, deleteTodo, ensureProjectChannel, fetchBootstrapIfChanged, fetchMessages, fetchOarSession, followStreamConversations, loadLocalHostConfig, moveHostData, pairWithCode, signInWithPassword, signInWithToken, signOutDevice, retryChiefThread, newClientMessageId, reportNotificationDeliveryFailed, retryFailedTurns, sendConversationMessage, startConversation, sendOarInput, sendTodoMessage, steerChiefMessage, stopAndDoneTodo, stopChiefThread, stopOarSession, uploadAttachment, withdrawChiefMessage } from "../../api/cairn-client";
import type { ActiveView, CairnChiefThread, CairnMessage, HostConfig, MessageArrival, PendingAttachment } from "../../api/types";
import { canUseThisComputer, runTasksHereFor, savedThisComputer, startThisComputer, stopThisComputer } from "../../api/this-computer";
import { extractMessageText } from "../../lib/format";
import {
  appendOptimisticMessage,
  applyIncomingStreamMessage,
  LOCAL_PARTIAL_PREFIX,
  reconcileFetchedSnapshot,
  reconcileServerAck,
} from "../../lib/thread-ledger";
import { hostConfig, selectedHost, savedHosts, switchingHostId, hostSwitchError, connectionState, connectionError, needsPairing, loginExpired, reconnecting, pairingBusy, bootstrapData, todoDetails, activeView, viewRequest, messages, messagesLoading, messagesError, messagesKept, modelNeededOpen, sendingMessage, activeRun, holdingUpdates, traceLocale, helperSessions, nativeAgents, liveActivity, pendingInputs, currentOarSession, oarRecords, oarLoading, oarError, liveStreamText, liveStreamThinking, streamConnected, foldedProjects, rightTabs, pendingAttachments, computerScreenSessions, selectionQuote, artifacts, artifactStatus, selectedMachineId, settingsOpen, onboardingOpen, settingsCache, activeTodos, currentTodo, currentConversationId, serverAccounts, recentlyClosed, backgroundNotifications, notificationPermission, sameView, pendingMachineEnrollments, dismissedEnrollmentIds, enrollmentError, retryingTurn, errorText, withHost, coordinatorDraft, githubCode, sessionBridge, occupiedServer, providerOrderOverride, settledQuestions } from "./state";
import { currentPresenceClientId, notePresenceActivity, resetLocalHostState, startHostEventStream, syncDesktopPresence } from "./local-host";
import { closeWorkerStream, closeHelper, scheduleChildrenRefresh, refreshCurrentOarSession, loadWorkerRecords, closeCoordinatorStream, loadCoordinatorRecords, getWorkerSessionId, resetWorkerRecordState, patchCurrentOarQueued } from "./oar-streams";
import { loadConversationModel, syncModelChoiceFromBootstrap } from "./models";
import { loadServerAccounts, openMachineEnrollmentFromDeepLink, refreshPendingMachineEnrollments } from "./machines";
import { activeTaskTodo, closeTaskTabByTodoId, openTaskTab, openTaskTabIds, outputs } from "./panels";
import { disposeAllTaskThreads, refreshOpenTaskThreadChildren, reloadErroredTaskThreads, syncOpenTaskThreads } from "./task-threads";
import { openOnboarding, readOnboardingDue, refreshNotificationPermission, setBackgroundNotifications } from "./ui-state";
import { loadArtifactsForActiveView, loadSettingsSection, bumpArtifactRequest } from "./settings";
import { notesLeft, removeNote, retryNote } from "./artifact-notes";
import { showWorkspace } from "./workspace-moves";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { draftScopeForView } from "../../lib/composer-drafts";
import { advanceLatestAssistantMessage, onSessionSwitch } from "../../lib/reply-ui/memory";

const MESSAGE_REFRESH_RETRY_SLOW_MS = 1_200;
const MESSAGE_REFRESH_RETRY_FAST_MS = 900;
const FOLLOW_RETRY_MS = 2_000;

function restoreTodo(todoId: string, title: string) {
  const host = hostConfig();
  if (!host) return;
  enqueueOptimisticMutation(host, { kind: "unarchive-todo", todoId });
  showToast(t("storeSessions.restored", { title }), { tone: "ok" });
}

export async function runTodoAction(
  todoId: string,
  action: "archive" | "stop-and-done" | "delete",
) {
  const host = hostConfig();
  if (!host) return;
  try {
    if (action === "archive") {
      const title = activeTodos().find((todo) => todo.id === todoId)?.title ?? t("storeSessions.taskFallback");
      enqueueOptimisticMutation(host, { kind: "archive-todo", todoId });
      closeTaskTabByTodoId(todoId, { recordClosed: false });
      const v = activeView();
      if (v.kind === "worker" && v.todoId === todoId) selectView({ kind: "coordinator" });
      showToast(t("storeSessions.archived", { title }), { tone: "ok", action: { label: t("storeProjSet.undo"), testID: "task-archive-undo", onPress: () => restoreTodo(todoId, title) } });
      return;
    } else if (action === "stop-and-done") {
      await stopAndDoneTodo(host, todoId);
    } else if (action === "delete") {
      await deleteTodo(host, todoId);
      closeTaskTabByTodoId(todoId, { recordClosed: false });
      const v = activeView();
      if (v.kind === "worker" && v.todoId === todoId) {
        selectView({ kind: "coordinator" });
      }
    }
    await refreshBootstrapQuiet();
  } catch (err) {
    showToast(t("storeSessions.actionFailed", { message: errorText(err) }));
  }
}

export async function stopActiveRun() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const v = activeView();
  try {
    if (v.kind === "worker") {
      const sid = currentTodo()?.oarSessionId;
      if (sid) {
        await stopOarSession(host, sid);
        await loadCurrentMessages();
        return;
      }
    }
    const tid = currentConversationId();
    if (tid && v.kind !== "worker") {
      await stopChiefThread(host, teamId, tid);
      activeRun.set(null);
      liveStreamText.set("");
      liveStreamThinking.set(false);
      liveActivity.set("");
    }
  } catch (err) {
    showToast(t("storeOar.stopFailed", { message: errorText(err) }));
  }
}

export async function retryActiveChief() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const tid = currentConversationId();
  if (!host || !teamId || !tid || activeView().kind === "worker") return;
  try {
    await retryChiefThread(host, teamId, tid);
  } catch (err) {
    showToast(t("storeSessions.retryFailed", { message: errorText(err) }));
  }
}

async function settleQuestion(
  requestId: string,
  settled: SettledQuestion,
  failure: string,
  send: (host: HostConfig, teamId: string, threadId: string) => Promise<unknown>,
) {
  const threadId = currentConversationId();
  if (!threadId) return;
  settledQuestions.set(new Map(settledQuestions()).set(requestId, settled));
  const sent = await withHost(failure, (host, teamId) => send(host, teamId, threadId));
  if (!sent) {
    const left = new Map(settledQuestions());
    left.delete(requestId);
    settledQuestions.set(left);
  }
  await loadCurrentMessages();
}

export function answerQuestion(requestId: string, answers: readonly QuestionAnswer[]) {
  return settleQuestion(requestId, { answers }, t("storeSessions.submitFailed"), (host, teamId, threadId) => answerChiefQuestion(host, teamId, threadId, requestId, answers));
}

export function dismissQuestion(requestId: string) {
  return settleQuestion(requestId, "dismissed", t("storeSessions.skipQuestionFailed"), (host, teamId, threadId) => cancelChiefQuestion(host, teamId, threadId, requestId));
}

export async function saveSecret(requestId: string, value: string): Promise<{ rejected: boolean; reason: string } | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { rejected: false, reason: t("storeSessions.notConnected") };
  try {
    const answered = await answerSecretRequest(host, teamId, { decision: "save", requestId, value });
    if (answered.outcome === "rejected") return { rejected: true, reason: answered.error };
  } catch (err) {
    return { rejected: false, reason: errorText(err) };
  }
  await loadCurrentMessages();
  return null;
}

export async function declineSecret(requestId: string) {
  await withHost(t("storeSessions.skipFailed"), (host, teamId) => answerSecretRequest(host, teamId, { decision: "cancel", requestId }));
  await loadCurrentMessages();
}

export async function linkCode(requestId: string, repository: Extract<CodeRequestAnswer, { decision: "link" }>["repository"]): Promise<string | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return t("storeSessions.notConnected");
  try {
    await answerCodeRequest(host, teamId, { decision: "link", requestId, repository });
  } catch (err) {
    return errorText(err);
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
  return null;
}

export async function declineCode(requestId: string) {
  await withHost(t("storeSessions.skipFailed"), (host, teamId) => answerCodeRequest(host, teamId, { decision: "cancel", requestId }));
  await loadCurrentMessages();
}

export async function approveCreateProject(
  requestId: string,
  name: string,
  repository?: Extract<ProjectCreateAnswer, { decision: "create" }>["repository"],
): Promise<string | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return t("storeSessions.notConnected");
  try {
    await answerProjectCreateRequest(host, teamId, {
      decision: "create",
      requestId,
      name,
      ...(repository !== undefined ? { repository } : {}),
    });
  } catch (err) {
    return errorText(err);
  }
  await Promise.all([loadCurrentMessages(), refreshBootstrapQuiet()]);
  return null;
}

export async function declineCreateProject(requestId: string) {
  await withHost(t("storeSessions.skipFailed"), (host, teamId) =>
    answerProjectCreateRequest(host, teamId, { decision: "cancel", requestId }),
  );
  await loadCurrentMessages();
}

let activeStream: { close: () => void; link: ReturnType<typeof createLiveLink>; teamId: string; url: string } | null = null;

let streamConnectionId: string | null = null;

let streamRevision = 0;

let followRetryTimer: ReturnType<typeof setTimeout> | null = null;

let loadingConversation: string | null = null;

let loadingToken: symbol | null = null;

const activeFetchBuffers = new Set<{ convId: string; items: CairnMessage[] }>();

const lastLiveWriteByConv = new Map<string, number>();

const bootstrapEtagByHost = new Map<string, string>();

let bootstrapFlight: Promise<void> | null = null;

let bootstrapAgain = false;

const tombstonesByConv = new Map<string, Set<string>>();

function noteLiveWrite(convId: string) {
  lastLiveWriteByConv.set(convId, Date.now());
}

function tombstonesFor(convId: string): ReadonlySet<string> | undefined {
  return tombstonesByConv.get(convId);
}

function addTombstone(convId: string, messageId: string) {
  let set = tombstonesByConv.get(convId);
  if (!set) {
    set = new Set<string>();
    tombstonesByConv.set(convId, set);
  }
  set.add(messageId);
}

function removeTombstone(convId: string, messageId: string) {
  const set = tombstonesByConv.get(convId);
  if (!set) return;
  set.delete(messageId);
  if (set.size === 0) tombstonesByConv.delete(convId);
}
let teamRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let notifListenerBound = false;
let pendingDeepLink: { route: DeepLinkRoute; onFocus?: () => void } | null = null;

function clearFollowRetry() {
  if (followRetryTimer) {
    clearTimeout(followRetryTimer);
    followRetryTimer = null;
  }
}

function setWorkspaceData(data: ReturnType<typeof bootstrapData>, opts?: { syncConversation?: boolean }) {
  const prior = bootstrapData();
  const prevConvId = prior ? currentConversationId() : null;
  if (!data || (prior && (prior.teamId !== data.teamId || prior.user?.id !== data.user?.id))) {
    recentlyClosed.length = 0;
    lastLiveWriteByConv.clear();
    tombstonesByConv.clear();
    disposeAllTaskThreads();
    todoDetails.set({});
    rightTabs.update((tabs) => tabs.filter((t) => t.kind !== "task-thread"));
  }
  const nextData = data && prior && prior.teamId === data.teamId && prior.user?.id === data.user?.id ? preserveBootstrapHydratedDetails(prior, data) : data;
  showWorkspace(nextData);
  if (!data || activeView().kind === "coordinator") syncModelChoiceFromBootstrap(data, activeView());
  if (data) syncOpenTaskThreads(openTaskTabIds());
  const v = activeView();
  if (v.kind === "worker") {
    const session = currentTodo()?.oarSessionId;
    if (session && session !== getWorkerSessionId()) {
      closeHelper();
      void loadCurrentMessages();
    }
  } else if (opts?.syncConversation !== false && prior && data) {
    const nextConvId = currentConversationId();
    if (nextConvId && nextConvId !== prevConvId) {
      void syncFollowedConversation(nextConvId);
      if (nextConvId !== shownConversation && nextConvId !== loadingConversation) {
        void loadCurrentMessages();
      }
    }
  }
  if (data && pendingDeepLink) {
    const queued = pendingDeepLink;
    pendingDeepLink = null;
    void applyDeepLinkRoute(queued.route, queued.onFocus);
  }
}

async function settleBootstrapFlight() {
  if (bootstrapFlight === null) return;
  bootstrapAgain = true;
  await bootstrapFlight;
}

function startBootstrapFlight(host: HostConfig) {
  const flight = (async () => {
    do {
      bootstrapAgain = false;
      const cacheKey = hostCacheKey(host);
      const snapshot = await fetchBootstrapIfChanged(host, bootstrapEtagByHost.get(cacheKey) ?? null);
      if (snapshot.status === "unchanged") continue;
      if (snapshot.etag !== null) bootstrapEtagByHost.set(cacheKey, snapshot.etag);
      setWorkspaceData(snapshot.data);
      writeCachedBootstrap(cacheKey, snapshot.data);
    } while (bootstrapAgain);
  })();
  bootstrapFlight = flight.finally(() => {
    bootstrapFlight = null;
  });
  return bootstrapFlight;
}

export async function refreshBootstrapQuiet() {
  const host = hostConfig();
  if (!host) return;
  try {
    if (bootstrapFlight !== null) {
      await settleBootstrapFlight();
      return;
    }
    await startBootstrapFlight(host);
  } catch {
  }
}

async function syncFollowedConversation(preferredConvId?: string | null, opts?: { catchUp?: boolean }) {
  clearFollowRetry();
  const host = hostConfig();
  const connId = streamConnectionId;
  if (!host || !connId) return;
  const convId = preferredConvId !== undefined ? preferredConvId : currentConversationId();
  streamRevision += 1;
  const rev = streamRevision;
  const ok = await followStreamConversations(host, connId, convId ? [convId] : [], rev);
  if (streamConnectionId !== connId || streamRevision !== rev) return;
  if (!ok) {
    followRetryTimer = setTimeout(() => {
      followRetryTimer = null;
      void syncFollowedConversation(undefined, { catchUp: true });
    }, FOLLOW_RETRY_MS);
    return;
  }
  if (opts?.catchUp && convId && activeView().kind !== "worker") {
    void loadCurrentMessages();
  }
}

function scheduleBootstrapRefresh() {
  if (teamRefreshTimer) clearTimeout(teamRefreshTimer);
  teamRefreshTimer = setTimeout(() => {
    void refreshBootstrapQuiet();
  }, 1500);
}

function isWatching(target: { kind: "thread" | "todo"; id: string }): boolean {
  if (!Window.get("main")?.state()?.focused) return false;
  return target.kind === "todo" ? activeTaskTodo()?.id === target.id : currentConversationId() === target.id;
}

function openNotification(id: string) {
  Window.get("main")?.focus();
  const target = notificationTarget(id);
  if (!target) return;
  if (target.kind === "todo") {
    const todo = activeTodos().find((t) => t.id === target.id);
    if (todo) openTaskTab(todo);
    return;
  }
  const projectId = bootstrapData()?.chiefThreads.find((t) => t.id === target.id)?.projectId;
  selectView(projectId ? { kind: "project", projectId } : { kind: "coordinator" });
}

function focusForDeepLink(onFocus?: () => void) {
  if (onFocus) {
    onFocus();
    return;
  }
  Window.get("main")?.focus();
}

async function refreshAuthTarget(authKind: DeepLinkAuthKind) {
  if (authKind === "github-connection") {
    githubCode.set(null);
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps")]);
    return;
  }
  if (authKind === "mcp-connector") {
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps")]);
    return;
  }
  await Promise.all([refreshBootstrapQuiet(), loadServerAccounts()]);
}

async function applyDeepLinkRoute(route: DeepLinkRoute, onFocus?: () => void): Promise<void> {
  focusForDeepLink(onFocus);
  if (route.kind === "todo") {
    let todo = activeTodos().find((t) => t.id === route.todoId);
    if (!todo) {
      await refreshBootstrapQuiet();
      todo = activeTodos().find((t) => t.id === route.todoId);
    }
    if (todo) {
      openTaskTab(todo);
      return;
    }
    showToast(t("storeSessions.taskNotFound"));
    return;
  }
  if (route.kind === "chief") {
    let thread = route.chiefId
      ? bootstrapData()?.chiefThreads.find((t) => t.id === route.chiefId)
      : undefined;
    if (route.chiefId && !thread) {
      await refreshBootstrapQuiet();
      thread = bootstrapData()?.chiefThreads.find((t) => t.id === route.chiefId);
    }
    const projectId = thread?.projectId ?? null;
    selectView(projectId ? { kind: "project", projectId } : { kind: "coordinator" });
    return;
  }
  if (route.kind === "machine-authorize") {
    await openMachineEnrollmentFromDeepLink(route.enrollId);
    return;
  }
  if (route.kind === "pair") {
    await signInTo({ way: "code", url: route.url, secret: route.code, deviceName: "Cairn" });
    return;
  }
  await applyAuthOutcomeRoute(route);
}

async function applyAuthOutcomeRoute(
  route: Extract<DeepLinkRoute, { kind: "auth-done" | "auth-error" }>,
): Promise<void> {
  if (route.kind === "auth-done") {
    await refreshAuthTarget(route.authKind);
    showToast(formatAuthDoneMessage(route.authKind));
    return;
  }
  await refreshBootstrapQuiet();
  showToast(route.message);
}

export async function handleDeepLink(rawUrl: string, onFocus?: () => void): Promise<boolean> {
  const parsed = parseDeepLink(rawUrl);
  if (!parsed.ok) return false;
  if (parsed.route.kind === "pair") {
    focusForDeepLink(onFocus);
    await applyDeepLinkRoute(parsed.route, onFocus);
    return true;
  }
  if (!bootstrapData()) {
    pendingDeepLink = { route: parsed.route, onFocus };
    focusForDeepLink(onFocus);
    return true;
  }
  await applyDeepLinkRoute(parsed.route, onFocus);
  return true;
}

function showNotification(record: NotificationRecordLike | undefined, delivery: NotificationDeliveryLike | null = null) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  void deliverNativeNotification({
    record, delivery, clientId: currentPresenceClientId(), isAvailable, backgroundEnabled: backgroundNotifications(), isWatching,
    show: (banner) => Notifications.show(banner),
    onShowError: () => { void refreshNotificationPermission(); },
    reportDeliveryFailed: host && teamId ? (entityId, deliveryId) => reportNotificationDeliveryFailed(host, teamId, entityId, deliveryId) : undefined,
  });
}

function bindNativeNotifications() {
  if (!isAvailable || notifListenerBound) return;
  notifListenerBound = true;
  Notifications.on("press", (press) => openNotification(press.id));
  if (!onboardingOpen() && backgroundNotifications() && notificationPermission() === "default") void setBackgroundNotifications(true);
}

export function stopLiveStream() {
  clearFollowRetry();
  if (teamRefreshTimer) {
    clearTimeout(teamRefreshTimer);
    teamRefreshTimer = null;
  }
  if (activeStream) {
    activeStream.link.close();
    activeStream.close();
    activeStream = null;
  }
  streamConnectionId = null;
  streamConnected.set(false);
}

function ensureLiveStream(host: HostConfig, teamId: string) {
  if (!isAvailable) return;
  bindNativeNotifications();
  if (activeStream && activeStream.teamId === teamId && activeStream.url === host.url) {
    void syncFollowedConversation();
    return;
  }
  stopLiveStream();
  const link = createLiveLink(() => void connect(hostConfig() ?? undefined));
  const handle = connectTeamStream(host, teamId, {
    onStatus: (connected) => {
      if (activeStream?.link !== link) return;
      streamConnected.set(connected);
      link.status(connected);
    },
    onHello: (connId) => {
      streamConnectionId = connId;
      void syncFollowedConversation(undefined, { catchUp: true });
      void flushOfflineOutboxForHost(host);
      void flushMutationOutboxForHost(host);
      if (activeView().kind === "worker" && oarError()) void loadCurrentMessages();
      reloadErroredTaskThreads(openTaskTabIds());
    },
    onConversationEvent: (conversationId, ev) => {
      if (conversationId !== currentConversationId()) return;
      const type = ev.type;
      if (type === "activity") {
        const activity = ev.activity as { resetLive?: boolean } | undefined;
        if (activity?.resetLive) {
          liveStreamText.set("");
          liveStreamThinking.set(false);
        }
        if (!liveActivity()) void loadCoordinatorRecords(host, conversationId);
        liveActivity.set(activityLabel(activity, traceLocale()));
      } else if (type === "text_delta" && typeof ev.text === "string") {
        liveActivity.set("");
        liveStreamThinking.set(false);
        liveStreamText.update((prev) => prev + ev.text);
      } else if (type === "thinking_delta" && typeof ev.text === "string") {
        liveStreamThinking.set(true);
      } else if (type === "message" && ev.message && typeof ev.message === "object") {
        const incoming = ev.message as CairnMessage;
        noteLiveWrite(conversationId);
        for (const buf of activeFetchBuffers) {
          if (buf.convId === conversationId) buf.items.push(incoming);
        }
        const incomingText = extractMessageText(incoming.content);
        messages.update((prev) => applyIncomingStreamMessage(prev, incoming, tombstonesFor(conversationId)));
        if (incoming.role === "assistant" && incomingText.trim().length > 0) {
          advanceLatestAssistantMessage(draftScopeForView(activeView()), incoming.id);
          liveActivity.set("");
          liveStreamThinking.set(false);
          liveStreamText.set("");
        }
      } else if (type === "step") {
        const step = ev.step as { status?: string } | undefined;
        if (step?.status === "done" || step?.status === "failed" || step?.status === "stopped") {
          activeRun.set(null);
          liveStreamText.set("");
          liveStreamThinking.set(false);
          liveActivity.set("");
          void loadCurrentMessages();
          scheduleBootstrapRefresh();
        }
      }
    },
    onNotification: (ev) => {
      showNotification(ev.notification as NotificationRecordLike | undefined, extractNotificationDelivery(ev));
      scheduleBootstrapRefresh();
    },
    onTeamEvent: (event) => {
      if (event.type === SSE_EVENT_TYPES.sessionUpdated) {
        scheduleChildrenRefresh(host);
        refreshCurrentOarSession(host);
        refreshOpenTaskThreadChildren(host, openTaskTabIds());
      }
      if (event.type === "machine_enrollments") void refreshPendingMachineEnrollments(host, teamId);
      const oauthOutcome = parseOAuthCallbackEvent(event);
      if (oauthOutcome) {
        void applyAuthOutcomeRoute(oauthOutcome);
        return;
      }
      scheduleBootstrapRefresh();
    },
  });
  activeStream = { ...handle, link, teamId, url: host.url };
}

const viewBackStack = signal<ActiveView[]>([]);

const viewForwardStack = signal<ActiveView[]>([]);

export const canGoBack = () => viewBackStack().length > 0;

export const canGoForward = () => viewForwardStack().length > 0;

export function goBack() {
  const back = viewBackStack();
  const target = back.at(-1);
  if (!target) return;
  batch(() => {
    viewBackStack.set(back.slice(0, -1));
    viewForwardStack.update((f) => [...f, activeView()]);
  });
  showView(target);
}

export function goForward() {
  const forward = viewForwardStack();
  const target = forward.at(-1);
  if (!target) return;
  batch(() => {
    viewForwardStack.set(forward.slice(0, -1));
    viewBackStack.update((b) => [...b, activeView()]);
  });
  showView(target);
}

let activeViewTouched = false;

export function selectView(view: ActiveView) {
  activeViewTouched = true;
  viewRequest.set({ view });
  if (sameView(activeView(), view)) return;
  batch(() => {
    viewBackStack.update((b) => [...b.slice(-49), activeView()]);
    viewForwardStack.set([]);
  });
  const host = hostConfig();
  if (host) writeSavedActiveView(hostCacheKey(host), view);
  showView(view);
}

function showView(view: ActiveView) {
  onSessionSwitch(draftScopeForView(view));
  batch(() => {
    activeView.set(view);
    resetWorkerRecordState();
    closeWorkerStream();
    closeCoordinatorStream();
    closeHelper();
    helperSessions.set([]);
    nativeAgents.set([]);
    bumpArtifactRequest();
    artifacts.set([]);
    artifactStatus.set("ready");
    messagesError.set(null);
    oarError.set(null);
    oarRecords.set([]);
    liveStreamText.set("");
    liveStreamThinking.set(false);
    liveActivity.set("");
    activeRun.set(null);
    selectionQuote.set(null);
  });
  void syncFollowedConversation();
  void loadCurrentMessages();
  if (rightTabs().some((t) => t.kind === "outputs" || t.kind === "output-preview")) {
    void loadArtifactsForActiveView();
  }
}


function normalizeHostEntry(parsed: Partial<SavedHostEntry>): SavedHostEntry | null {
  if (parsed.source === "this-computer") return savedThisComputer;
  if (!parsed.url || !parsed.token) return null;
  const cleanUrl = parsed.url.replace(/\/+$/, "");
  return {
    id: parsed.id ?? cleanUrl,
    name: parsed.name ?? cleanUrl,
    url: cleanUrl,
    token: parsed.token,
    source: parsed.source ?? "paired",
    deviceId: parsed.deviceId,
    environmentId: parsed.environmentId,
    runsTasksHere: parsed.runsTasksHere,
  };
}

function sameHostEntry(a: SavedHostEntry, b: SavedHostEntry): boolean {
  if (a.source === "this-computer" || b.source === "this-computer") return a.source === b.source;
  return a.id === b.id || (a.url ?? "").replace(/\/+$/, "") === (b.url ?? "").replace(/\/+$/, "");
}

function mergeHostIntoList(list: readonly SavedHostEntry[], entry: SavedHostEntry): SavedHostEntry[] {
  const stored: SavedHostEntry =
    entry.source === "this-computer" ? savedThisComputer : { ...entry, url: entry.url.replace(/\/+$/, "") };
  const idx = list.findIndex((item) => sameHostEntry(item, stored));
  if (idx === -1) return [...list, stored];
  const next = list.slice();
  next[idx] = stored;
  return next;
}

async function persistSavedHosts(list: readonly SavedHostEntry[]): Promise<void> {
  savedHosts.set([...list]);
  await Storage.setItem(STORAGE_KEYS.HOSTS, JSON.stringify(list)).catch(() => {});
}

export async function loadSavedHosts(): Promise<SavedHostEntry[]> {
  let list: SavedHostEntry[] = [];
  try {
    const raw = await Storage.getItem(STORAGE_KEYS.HOSTS);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const normalized = normalizeHostEntry(item as Partial<SavedHostEntry>);
          if (normalized) list = mergeHostIntoList(list, normalized);
        }
      }
    }
  } catch {
  }
  const active = await loadSavedHost();
  if (active) list = mergeHostIntoList(list, active);
  if (canUseThisComputer() && !list.some((item) => item.source === "this-computer")) {
    list = [savedThisComputer, ...list];
  }
  savedHosts.set(list);
  return list;
}

export async function upsertSavedHost(entry: SavedHostEntry): Promise<void> {
  const current = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  await persistSavedHosts(mergeHostIntoList(current, entry));
}

export async function removeSavedHost(id: string): Promise<boolean> {
  const active = hostConfig();
  if (active && (active.id === id || (id === "this-computer" && active.source === "this-computer"))) {
    hostSwitchError.set(t("storeSessions.cannotRemoveActiveHost"));
    return false;
  }
  const current = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  const removed = current.find((item) => item.id === id);
  const next = current.filter((item) => item.id !== id);
  if (!removed) return false;
  hostSwitchError.set(null);
  await persistSavedHosts(next);
  void clearHostCache(hostCacheKey(removed)); void clearHostOutbox(hostCacheKey(removed));
  return true;
}

export async function switchToSavedHost(id: string): Promise<boolean> {
  if (switchingHostId()) return false;
  const list = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  const target = list.find((item) => item.id === id);
  if (!target) {
    hostSwitchError.set(t("storeSessions.hostNotFound"));
    return false;
  }
  const prev = hostConfig();
  if (prev && sameHostEntry(prev, target) && connectionState() === "connected") return true;
  switchingHostId.set(target.id);
  hostSwitchError.set(null);
  try {
    const resolved = target.source === "this-computer" ? await startThisComputer() : target;
    await settleBootstrapFlight();
    await fetchBootstrapIfChanged(resolved, null);
    const toStore = target.source === "this-computer" ? savedThisComputer : resolved;
    await Storage.setItem(STORAGE_KEYS.HOST, JSON.stringify(toStore)).catch(() => {});
    await upsertSavedHost(toStore);
    if (prev?.source === "this-computer" && toStore.source !== "this-computer" && !toStore.runsTasksHere) {
      resetLocalHostState();
      void stopThisComputer().catch(() => {});
    }
    needsPairing.set(false);
    await connectAndBootstrap(toStore);
    return true;
  } catch (err) {
    const msg = errorText(err);
    hostSwitchError.set(msg);
    showToast(t("storeSessions.switchHostFailed", { message: msg }), { tone: "error" });
    return false;
  } finally {
    switchingHostId.set(null);
  }
}

async function loadSavedHost(): Promise<SavedHostEntry | null> {
  try {
    const raw = await Storage.getItem(STORAGE_KEYS.HOST);
    if (!raw) return null;
    return normalizeHostEntry(JSON.parse(raw) as Partial<SavedHostEntry>);
  } catch {
    return null;
  }
}

async function connectWith(request: () => Promise<HostConfig | null>): Promise<boolean> {
  pairingBusy.set(true);
  connectionError.set(null);
  hostSwitchError.set(null);
  try {
    const cfg = await request();
    if (!cfg) return false;
    const toStore = cfg.source === "this-computer" ? savedThisComputer : cfg;
    await Storage.setItem(STORAGE_KEYS.HOST, JSON.stringify(toStore)).catch(() => {});
    await upsertSavedHost(toStore);
    if (cfg.source !== "this-computer" && !cfg.runsTasksHere) {
      resetLocalHostState();
      void stopThisComputer().catch(() => {});
    }
    await connectAndBootstrap(cfg);
    return true;
  } catch (err) {
    connectionError.set(errorText(err));
    return false;
  } finally {
    pairingBusy.set(false);
  }
}

export interface SignIn {
  way: SignInWay;
  url: string;
  secret: string;
  deviceName: string;
}

const SIGN_IN: Record<SignInWay, typeof pairWithCode> = {
  password: signInWithPassword,
  code: pairWithCode,
  token: signInWithToken,
};

const requestSignIn = (signIn: SignIn) => SIGN_IN[signIn.way](signIn.url, signIn.secret, signIn.deviceName);

export function signInTo(signIn: SignIn): Promise<boolean> {
  return connectWith(() => requestSignIn(signIn));
}

export async function moveToServer(signIn: SignIn): Promise<boolean> {
  const from = hostConfig();
  if (from?.source !== "this-computer") return false;
  const moved = await connectWith(async () => {
    const to = await requestSignIn(signIn);
    const release = () => (signIn.way === "token" ? Promise.resolve() : signOutDevice(to).catch(() => {}));
    const answer = await moveHostData(from, to, false).catch(async (err: unknown) => {
      await release();
      throw err;
    });
    if (answer.moved) return { ...to, runsTasksHere: true };
    occupiedServer.set({ to, content: answer.counts, release });
    return null;
  });
  if (moved) announceMove();
  return moved;
}

const announceMove = () => showToast(t("storeSessions.migrated"), { tone: "ok" });

export async function replaceOccupiedServer(): Promise<boolean> {
  const from = hostConfig();
  const target = occupiedServer();
  if (from?.source !== "this-computer" || !target) return false;
  const moved = await connectWith(async () => {
    const { moved: done } = await moveHostData(from, target.to, true);
    if (!done) throw new Error(t("storeSessions.serverTooOld"));
    return { ...target.to, runsTasksHere: true };
  });
  if (!moved) return false;
  occupiedServer.set(null);
  announceMove();
  return true;
}

export async function useOccupiedServer(): Promise<boolean> {
  const target = occupiedServer();
  if (!target) return false;
  const connected = await connectWith(async () => target.to);
  if (connected) occupiedServer.set(null);
  return connected;
}

export function leaveOccupiedServer(): void {
  void occupiedServer()?.release();
  occupiedServer.set(null);
  connectionError.set(null);
}

export async function setRunsTasksHere(on: boolean) {
  const host = hostConfig();
  if (!host || host.source === "this-computer") return;
  try {
    if (on) await runTasksHereFor(host);
    else await stopThisComputer();
    const next = { ...host, runsTasksHere: on };
    hostConfig.set(next);
    await Storage.setItem(STORAGE_KEYS.HOST, JSON.stringify(next));
    await upsertSavedHost(next);
    if (on) {
      startHostEventStream();
      await refreshBootstrapQuiet();
    } else {
      resetLocalHostState();
    }
  } catch (err) {
    showToast(errorText(err), { tone: "error" });
  }
}

export async function useThisComputer(): Promise<boolean> {
  return connectWith(startThisComputer);
}

export async function signOutHost() {
  stopRetrying();
  const activeHost = hostConfig();
  stopLiveStream();
  resetLocalHostState();
  activeViewTouched = false;
  if (activeHost?.source === "this-computer") {
    await stopThisComputer().catch(() => {});
  } else if (activeHost?.token) {
    if (activeHost.runsTasksHere) await stopThisComputer().catch(() => {});
    await signOutDevice(activeHost).catch(() => {});
  }
  await Storage.removeItem(STORAGE_KEYS.HOST).catch(() => {});
  if (activeHost) { void clearHostCache(hostCacheKey(activeHost)); void clearHostOutbox(hostCacheKey(activeHost)); }
  if (activeHost && activeHost.source !== "this-computer") await persistSavedHosts(savedHosts().filter((item) => !sameHostEntry(item, activeHost)));
  closeWorkerStream();
  closeCoordinatorStream();
  closeHelper();
  disposeAllTaskThreads();
  onSessionSwitch(null);
  batch(() => {
    hostConfig.set(null);
    selectedHost.set(null);
    serverAccounts.set(null);
    settingsCache.set({});
    setWorkspaceData(null);
    shownConversation = null;
    loadingConversation = null;
    loadingToken = null;
    messages.set([]);
    oarRecords.set([]);
    pendingAttachments.set([]);
    pendingMachineEnrollments.set([]);
    dismissedEnrollmentIds.set({});
    enrollmentError.set(null);
    computerScreenSessions.set({});
    connectionState.set("idle");
    connectionError.set(null);
    needsPairing.set(true);
    settingsOpen.set(false);
  });
}

const RETRY_FIRST_MS = 2000;
const RETRY_LONGEST_MS = 30_000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryMs = RETRY_FIRST_MS;

function stopRetrying() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryMs = RETRY_FIRST_MS;
}

function retryLater() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void reconnect(), retryMs);
  retryMs = Math.min(retryMs * 2, RETRY_LONGEST_MS);
}

export async function reconnect() {
  if (connectionState() !== "error" || loginExpired() || reconnecting()) return;
  reconnecting.set(true);
  await connect(hostConfig() ?? selectedHost() ?? undefined);
  reconnecting.set(false);
}

export function signInAgain() {
  stopRetrying();
  batch(() => {
    connectionState.set("idle");
    connectionError.set(null);
    needsPairing.set(true);
  });
}

export async function connectAndBootstrap(chosen?: SavedHostEntry) {
  stopRetrying();
  loginExpired.set(false);
  connectionState.set("loading");
  connectionError.set(null);
  await connect(chosen);
}

async function loadCachedSnapshot(key: string, url: string) {
  const [cached, savedView] = await Promise.all([readCachedBootstrap(key, url), readSavedActiveView(key)]);
  if (!cached || bootstrapData()) return null;
  return { cached, nextView: activeViewTouched ? activeView() : reconcileActiveView(savedView, cached) };
}

function applyCachedSnapshot(cached: NonNullable<ReturnType<typeof bootstrapData>>, nextView: ReturnType<typeof activeView>) {
  if (!activeViewTouched && !sameView(activeView(), nextView)) activeView.set(nextView);
  setWorkspaceData(cached, { syncConversation: false });
  syncModelChoiceFromBootstrap(cached, nextView);
}

async function hydrateCachedWorkspace(found: SavedHostEntry) {
  if (bootstrapData()) return;
  const snap = await loadCachedSnapshot(hostCacheKey(found), found.url ?? "");
  if (!snap) return;
  const { cached, nextView } = snap;
  batch(() => {
    applyCachedSnapshot(cached, nextView);
    const firstMachine = !selectedMachineId() ? (cached.machines.find((m) => m.online) ?? cached.machines[0]) : null;
    if (firstMachine) selectedMachineId.set(firstMachine.id);
    if (Object.keys(foldedProjects()).length === 0) {
      foldedProjects.set(Object.fromEntries(cached.projects.slice(1).map((p) => [p.id, true])));
    }
  });
  if (nextView.kind === "worker") return;
  const convId = currentConversationId();
  if (!convId) {
    messages.set([]);
    messagesLoading.set(false);
    return;
  }
  const cachedMsgs = await readCachedMessages(convId, hostCacheKey(found));
  if (!sameView(activeView(), nextView) || shownConversation) return;
  if (cachedMsgs) {
    messages.set(cachedMsgs);
    shownConversation = convId;
  }
  messagesLoading.set(!cachedMsgs);
}

async function connect(chosen?: SavedHostEntry) {
  let reached = false;
  try {
    const firstRun = await readOnboardingDue();
    const found = chosen ?? (await loadSavedHost()) ?? (await loadLocalHostConfig());
    selectedHost.set(found ?? null);
    if (found && !isReadyHostConfig(found) && hostConfig()?.source === "this-computer") {
      hostConfig.set(null);
    }
    if (found) await hydrateCachedWorkspace(found);
    const cfg = found?.source === "this-computer" ? await startThisComputer() : found;
    if (!isReadyHostConfig(cfg)) {
      batch(() => {
        hostConfig.set(null);
        connectionState.set("idle");
        needsPairing.set(true);
      });
      return;
    }
    reached = true;
    if (!firstRun) needsPairing.set(false);
    if (hostConfig()?.url !== cfg.url) {
      serverAccounts.set(null);
      settingsCache.set({});
    }
    selectedHost.set(cfg);
    hostConfig.set(cfg);
    void hydrateOfflineOutbox();
    void hydrateMutationOutbox();
    const host = cfg;
    const cacheKey = hostCacheKey(host);
    if (!bootstrapData()) {
      const snap = await loadCachedSnapshot(cacheKey, host.url);
      if (snap) {
        batch(() => applyCachedSnapshot(snap.cached, snap.nextView));
        void loadCurrentMessages();
      }
    }
    await settleBootstrapFlight();
    const loaded = await fetchBootstrapIfChanged(host, null);
    const data = loaded.data;
    if (loaded.etag !== null) bootstrapEtagByHost.set(cacheKey, loaded.etag);
    stopRetrying();
    if (host.runsTasksHere) void runTasksHereFor(host).catch((err: unknown) => showToast(errorText(err), { tone: "error" }));
    writeCachedBootstrap(cacheKey, data);
    batch(() => {
      const nextView = reconcileActiveView(activeView(), data);
      if (!sameView(activeView(), nextView)) activeView.set(nextView);
      setWorkspaceData(data, { syncConversation: false });
      if (firstRun && !onboardingOpen()) openOnboarding();
      needsPairing.set(false);
      connectionState.set("connected");
      connectionError.set(null);
      if (!selectedMachineId()) {
        const firstOnline = data.machines.find((m) => m.online) ?? data.machines[0];
        if (firstOnline) selectedMachineId.set(firstOnline.id);
      }
      if (Object.keys(foldedProjects()).length === 0) {
        const initial: Record<string, boolean> = {};
        data.projects.forEach((p, idx) => {
          if (idx > 0) initial[p.id] = true;
        });
        foldedProjects.set(initial);
      }
    });
    await loadCurrentMessages();
    ensureLiveStream(cfg, data.teamId);
    setOutboxFlushedCallback((item) => {
      if (item.scope.kind === "worker") {
        refreshCurrentOarSession(cfg);
      } else if (!item.scope.conversationId) {
        void refreshBootstrapQuiet().then(() => syncFollowedConversation()).then(() => loadCurrentMessages());
      } else {
        scheduleBootstrapRefresh();
        void loadCurrentMessages();
      }
    });
    void flushOfflineOutboxForHost(cfg);
    setMutationOutboxCallbacks({
      onFlushed: (item) => {
        if (item.op.kind !== "rename-project" && item.op.kind !== "move-project-group") {
          scheduleBootstrapRefresh();
        }
      },
      onFailed: (item, err) => {
        if (item.op.kind === "answer-approval") {
          const left = new Map(settledQuestions());
          left.delete(item.op.requestId);
          settledQuestions.set(left);
          showToast(t("approval.failed"), { tone: "error" });
          return;
        }
        if (item.op.kind === "reorder-providers") {
          providerOrderOverride.set(null);
          showToast(t("storeModels.reorderFailed"), { tone: "error" });
          void refreshBootstrapQuiet();
          return;
        }
        showToast(
          item.op.kind === "rename-todo"
            ? t("ui.taskMenu.renameFailed")
            : item.op.kind === "rename-project"
              ? t("storeProjects.renameFailed")
              : item.op.kind === "move-project-group"
                ? t("storeProjects.moveFailed")
                : t("storeSessions.actionFailed", { message: errorText(err) }),
          { tone: "error" },
        );
        void refreshBootstrapQuiet();
      },
    });
    void flushMutationOutboxForHost(cfg);
    void refreshPendingMachineEnrollments(cfg, data.teamId);
    void loadSavedHosts();
    if (host.source === "this-computer" || host.runsTasksHere) {
      startHostEventStream();
      void syncDesktopPresence();
    }
  } catch (err) {
    batch(() => {
      if (reached) needsPairing.set(false);
      connectionState.set("error");
      const stoppedHere = (hostConfig() ?? selectedHost())?.source === "this-computer" && err instanceof RequestError;
      connectionError.set(stoppedHere ? t("storeSessions.localStopped") : errorText(err));
      loginExpired.set(isLoginExpired(err));
    });
    if (!loginExpired()) retryLater();
  }
}

let shownConversation: string | null = null;
const MESSAGE_PAGE = 40;

export async function loadCurrentMessages() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  if (!host) return;
  void loadConversationModel(host, v);

  if (v.kind === "worker") {
    const todo = activeTodos().find((t) => t.id === v.todoId);
    if (todo?.oarSessionId) {
      shownConversation = null;
      messages.set([]);
      messagesLoading.set(false);
      void loadArtifactsForActiveView();
      await loadWorkerRecords(host, todo.oarSessionId);
      return;
    }
    oarRecords.set([]);
    oarLoading.set(false);
  } else {
    oarRecords.set([]);
  }

  let convId = currentConversationId();
  let token: symbol | null = null;
  if (!convId && v.kind === "project" && teamId) {
    try {
      const ch = await ensureProjectChannel(host, teamId, v.projectId);
      convId = ch.threadId ?? ch.id ?? null;
      if (convId) {
        token = Symbol(convId);
        loadingConversation = convId;
        loadingToken = token;
      }
      await refreshBootstrapQuiet();
      await syncFollowedConversation(convId);
    } catch {
      if (token && loadingToken === token) {
        loadingConversation = null;
        loadingToken = null;
      }
    }
  }

  if (!convId) {
    if (token && loadingToken === token) {
      loadingConversation = null;
      loadingToken = null;
    }
    shownConversation = null;
    messages.set([]);
    activeRun.set(null);
    holdingUpdates.set(null);
    messagesLoading.set(false);
    return;
  }
  if (!token) {
    token = Symbol(convId);
    loadingConversation = convId;
    loadingToken = token;
  }
  const fetchBuf = { convId, items: [] as CairnMessage[] };
  activeFetchBuffers.add(fetchBuf);
  const reloading = shownConversation === convId;
  if (!reloading) {
    const cached = await readCachedMessages(convId, hostCacheKey(host));
    if (!sameView(activeView(), v)) {
      activeFetchBuffers.delete(fetchBuf);
      if (loadingToken === token) {
        loadingConversation = null;
        loadingToken = null;
      }
      return;
    }
    messagesLoading.set(!cached);
    messages.set(cached ?? []);
    if (cached) shownConversation = convId;
  }
  messagesError.set(null);
  const fetchStartedAt = Date.now();
  try {
    const res = await fetchMessages(host, convId, MESSAGE_PAGE);
    if (!sameView(activeView(), v)) return;
    const shown = shownConversation === convId ? messages() : [];
    messages.set(
      reconcileFetchedSnapshot(shown, res.messages, fetchBuf.items, {
        pageSize: MESSAGE_PAGE,
        fetchStartedAt,
        lastLiveWriteAt: lastLiveWriteByConv.get(convId) ?? 0,
        tombstones: tombstonesFor(convId),
      }),
    );
    shownConversation = convId;
    activeRun.set(res.activeRun ?? null);
    holdingUpdates.set(res.holdingUpdates ?? null);
    if (v.kind !== "worker") void loadCoordinatorRecords(host, convId);
    void writeCachedMessages(convId, res.messages, hostCacheKey(host));
  } catch (err) {
    activeRun.set(null);
    holdingUpdates.set(null);
    messagesKept.set(shownConversation === convId);
    messagesError.set(errorText(err));
  } finally {
    activeFetchBuffers.delete(fetchBuf);
    if (loadingToken === token) {
      loadingConversation = null;
      loadingToken = null;
    }
    messagesLoading.set(false);
  }
}

const pickedFiles = new Map<string, File>();

export function removePendingAttachment(id: string) {
  if (pendingAttachments().some((a) => a.id === id && a.note)) return void removeNote(id);
  pickedFiles.delete(id);
  pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
}

async function uploadPickedFile(file: File) {
  if (!hostConfig()) {
    showToast(t("storeSessions.connectCairnFirst"));
    return;
  }
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  pickedFiles.set(id, file);
  pendingAttachments.update((prev) => [
    ...prev,
    { id, fileName: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size, uploading: true },
  ]);
  await uploadPending(id, file);
}

export async function retryPendingAttachment(id: string) {
  if (pendingAttachments().some((a) => a.id === id && a.note)) return retryNote(id);
  const file = pickedFiles.get(id);
  if (file) await uploadPending(id, file);
}

async function uploadPending(id: string, file: File) {
  const host = hostConfig();
  if (!host) return;
  const patch = (change: Partial<PendingAttachment>) => pendingAttachments.update((prev) => prev.map((a) => (a.id === id ? { ...a, ...change } : a)));
  patch({ uploading: true, error: undefined });
  try {
    const { token, key, attachmentId } = await uploadAttachment(host, file, "message");
    pickedFiles.delete(id);
    patch({ uploading: false, token, key, attachmentId });
  } catch (err) {
    patch({ uploading: false, error: errorText(err) });
  }
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

const DROP_MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/plain",
  py: "text/plain",
  csv: "text/csv",
};

export async function uploadDroppedUris(uris: readonly string[]) {
  const uploads: Promise<void>[] = [];
  for (const raw of uris) {
    if (!raw.startsWith("file://")) continue;
    const decodedPath = decodeURIComponent(new URL(raw).pathname);
    const name = decodedPath.split("/").filter(Boolean).at(-1) ?? "attachment";
    try {
      const about = await stat(decodedPath);
      if (about.isDirectory() || about.size > MAX_ATTACHMENT_BYTES) {
        const msg = about.isDirectory() ? t("storeSessions.dropDir") : t("storeSessions.dropTooLarge");
        showToast(getLocale().startsWith("zh") ? joinWords(name, msg) : `${name} ${msg}`);
        continue;
      }
      const data = await readFile(decodedPath);
      const ext = (name.split(".").pop() || "").toLowerCase();
      const mime = DROP_MIME_BY_EXT[ext] ?? "application/octet-stream";
      uploads.push(uploadPickedFile(new File([new Uint8Array(data)], name, { type: mime })));
    } catch {
      const p = t("storeSessions.dropUnreadablePrefix");
      const s = t("storeSessions.dropUnreadableSuffix");
      showToast(getLocale().startsWith("zh") ? joinWords(p, name, s) : `${p} ${name} ${s}`);
    }
  }
  await Promise.all(uploads);
}

export async function uploadPastedFiles(paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) {
  await Promise.all(paste.files.map((file) => uploadPickedFile(new File([file.data], file.name, { type: file.mime }))));
}

export async function pickAndUploadFiles() {
  try {
    const { items } = await pickAttachmentViaNativeBridge("files", {
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    for (const item of items) if (item.status === "tooLarge" || !item.file) showToast(t("storeSessions.pickedTooLarge", { name: item.name ?? "" }));
    await Promise.all(items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file)] : [])));
  } catch (err) {
    showToast(t("storeSessions.pickFileFailed", { message: errorText(err) }));
  }
}

export async function pickAndUploadImages() {
  try {
    const { items } = await pickAttachmentViaNativeBridge("images", {
      pickImages: (opts) => Picker.pickImages(opts),
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    await Promise.all(items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file)] : [])));
  } catch (err) {
    showToast(t("storeSessions.pickImageFailed", { message: errorText(err) }));
  }
}

export async function retryLastTurn() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId || retryingTurn()) return;
  retryingTurn.set(true);
  try {
    await retryFailedTurns(host, teamId, threadId);
    await loadCurrentMessages();
  } catch (err) {
    showToast(t("storeSessions.retryFailed", { message: errorText(err) }));
  } finally {
    retryingTurn.set(false);
  }
}

function patchChiefThreadPending(threadId: string, updater: (thread: CairnChiefThread) => CairnChiefThread) {
  bootstrapData.update((boot) => {
    if (!boot) return boot;
    return { ...boot, chiefThreads: boot.chiefThreads.map((t) => (t.id === threadId ? updater(t) : t)) };
  });
}

export async function submitMessage(raw: string, arrival?: MessageArrival, replyUiContext?: string | null): Promise<boolean> {
  const notes = pendingAttachments().flatMap((a) => (a.note ? [a.note.id] : []));
  const sent = await deliverMessage(raw, arrival, notes, replyUiContext);
  if (sent && notes.length > 0) notesLeft(notes);
  return sent;
}

async function deliverMessage(
  raw: string,
  arrival?: MessageArrival,
  noteIds: readonly string[] = [],
  replyUiContext?: string | null,
): Promise<boolean> {
  const cleanReplyUiContext = replyUiContext?.trim() || undefined;
  const readyAtts = pendingAttachments().filter((a) => !a.uploading && !a.error && a.token);
  const attTokens = readyAtts.map((a) => a.token!).join("\n");
  const trimmed = raw.trim();
  const content = trimmed && attTokens ? `${trimmed}\n\n${attTokens}` : trimmed || attTokens;
  if (!content) return false;
  if (pendingAttachments().some((a) => a.error)) {
    showToast(t("storeSessions.uploadFailedBeforeSend"));
    return false;
  }
  if (pendingAttachments().some((a) => a.uploading)) {
    showToast(t("storeSessions.waitUpload"));
    return false;
  }
  const host = hostConfig();
  if (!host) return false;

  const v = activeView();
  notePresenceActivity();
  sendingMessage.set(true);
  try {
    if (v.kind === "worker") {
      const todo = activeTodos().find((t) => t.id === v.todoId);
      const workerScope = { kind: "worker" as const, todoId: v.todoId, oarSessionId: todo?.oarSessionId ?? null };
      if (hasPendingOutboxForScope(host, workerScope)) {
        enqueueOfflineMessage({ host, clientMessageId: newClientMessageId(), scope: workerScope, content, arrival, noteIds });
        void flushOfflineOutboxForHost(host);
        pendingAttachments.set([]);
        return true;
      }
      if (todo?.oarSessionId) {
        const cid = newClientMessageId();
        const sessionId = todo.oarSessionId;
        if (arrival === "queue") {
          patchCurrentOarQueued(sessionId, (prev) =>
            prev.some((q) => q.clientMessageId === cid) ? prev : [...prev, { clientMessageId: cid, text: content, at: Date.now() }],
          );
          try {
            await sendOarInput(host, sessionId, content, cid, arrival);
          } catch (err) {
            patchCurrentOarQueued(sessionId, (prev) => prev.filter((q) => q.clientMessageId !== cid));
            if (isOfflineRetryableError(err)) {
              enqueueOfflineMessage({ host, clientMessageId: cid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: sessionId }, content, arrival, noteIds });
              pendingAttachments.set([]);
              return true;
            }
            throw err;
          }
          refreshCurrentOarSession(host);
          pendingAttachments.set([]);
          return true;
        }
        pendingInputs.update((prev) => [...prev, { sessionId, id: cid, text: content }]);
        try {
          await sendOarInput(host, sessionId, content, cid, arrival);
        } catch (err) {
          pendingInputs.update((prev) => prev.filter((p) => p.id !== cid));
          if (isOfflineRetryableError(err)) {
            enqueueOfflineMessage({ host, clientMessageId: cid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: sessionId }, content, arrival, noteIds });
            pendingAttachments.set([]);
            return true;
          }
          throw err;
        }
        pendingAttachments.set([]);
        return true;
      }
      const fallbackCid = newClientMessageId();
      try {
        await sendTodoMessage(host, v.todoId, content, fallbackCid);
      } catch (err) {
        if (isOfflineRetryableError(err)) {
          enqueueOfflineMessage({ host, clientMessageId: fallbackCid, scope: { kind: "worker", todoId: v.todoId, oarSessionId: null }, content, arrival, noteIds });
          pendingAttachments.set([]);
          return true;
        }
        throw err;
      }
      pendingAttachments.set([]);
      setTimeout(() => void loadCurrentMessages(), MESSAGE_REFRESH_RETRY_SLOW_MS);
      return true;
    }

    const convId = currentConversationId();
    const teamId = bootstrapData()?.teamId;
    if (!teamId) return false;
    const convScope = {
      kind: "conversation" as const,
      conversationId: convId ?? null,
      projectId: v.kind === "project" ? v.projectId : null,
      teamId,
    };
    if (hasPendingOutboxForScope(host, convScope)) {
      enqueueOfflineMessage({
        host,
        clientMessageId: newClientMessageId(),
        scope: convScope,
        content,
        arrival,
        replyUiContext: cleanReplyUiContext,
        noteIds,
      });
      void flushOfflineOutboxForHost(host);
      pendingAttachments.set([]);
      return true;
    }
    const clientMessageId = newClientMessageId();
    const localId = `local-${clientMessageId}`;
    const sendNow = Date.now();
    const frozenText = arrival === "interrupt" ? liveStreamText() : "";
    const partialId = frozenText.trim().length > 0 ? `${LOCAL_PARTIAL_PREFIX}${clientMessageId}` : null;
    if (convId) noteLiveWrite(convId);
    batch(() => {
      messages.update((prev) => {
        const tombstones = convId ? tombstonesFor(convId) : undefined;
        const withPartial =
          partialId !== null
            ? [...prev, { id: partialId, role: "assistant", content: [{ type: "text", text: frozenText }], createdAt: sendNow - 1 }]
            : prev;
        return appendOptimisticMessage(
          withPartial,
          { id: localId, role: "user", content, clientMessageId, createdAt: sendNow },
          tombstones,
        );
      });
      if (partialId !== null) {
        liveStreamText.set("");
        liveStreamThinking.set(false);
        liveActivity.set("");
      }
    });
    let response: unknown;
    try {
      const message = {
        content,
        clientMessageId,
        projectId: v.kind === "project" ? v.projectId : null,
        ...(arrival ? { arrival } : {}),
        ...(cleanReplyUiContext ? { replyUiContext: cleanReplyUiContext } : {}),
      };
      response = convId ? await sendConversationMessage(host, convId, message) : await startConversation(host, teamId, message);
    } catch (err) {
      let hadPartial = false;
      messages.update((prev) => {
        hadPartial = partialId !== null && prev.some((m) => m.id === partialId);
        return prev.filter((m) => m.id !== localId && (partialId === null || m.id !== partialId));
      });
      if (hadPartial && liveStreamText().length === 0) liveStreamText.set(frozenText);
      if (isOfflineRetryableError(err)) {
        enqueueOfflineMessage({
          host,
          clientMessageId,
          scope: convScope,
          content,
          arrival,
          replyUiContext: cleanReplyUiContext,
          noteIds,
        });
        pendingAttachments.set([]);
        return true;
      }
      throw err;
    }
    const payload = response as { message?: CairnMessage; thread?: CairnChiefThread } | undefined;
    if (payload?.message?.id) {
      const saved = payload.message;
      if (convId) {
        noteLiveWrite(convId);
        for (const buf of activeFetchBuffers) {
          if (buf.convId === convId) buf.items.push(saved);
        }
      }
      messages.update((prev) => reconcileServerAck(prev, localId, saved, convId ? tombstonesFor(convId) : undefined));
    }
    if (convId && payload?.thread) {
      if (payload.thread.activeRun !== undefined) activeRun.set(payload.thread.activeRun);
      if (payload.thread.pending) {
        const nextPending = payload.thread.pending;
        patchChiefThreadPending(convId, (t) => ({ ...t, pending: nextPending }));
      }
    }
    pendingAttachments.set([]);
    if (!convId) {
      await refreshBootstrapQuiet();
      await syncFollowedConversation();
      await loadCurrentMessages();
    } else if (arrival === "queue") {
      scheduleBootstrapRefresh();
    } else if (!streamConnected()) {
      setTimeout(() => void loadCurrentMessages(), MESSAGE_REFRESH_RETRY_FAST_MS);
    }
    return true;
  } catch (err) {
    if (needsModel(err)) {
      modelNeededOpen.set(true);
    } else {
      showToast(t("storeOar.sendFailed", { message: errorText(err) }));
    }
    return false;
  } finally {
    sendingMessage.set(false);
  }
}

export async function sendQueuedChiefMessage(messageId: string): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId) return;
  patchChiefThreadPending(threadId, (t) => ({ ...t, pending: (t.pending ?? []).filter((p) => p.messageId !== messageId) }));
  try {
    await steerChiefMessage(host, teamId, threadId, messageId);
    scheduleBootstrapRefresh();
  } catch (err) {
    showToast(t("storeOar.sendFailed", { message: errorText(err) }));
    await refreshBootstrapQuiet();
  }
}

export async function withdrawQueuedChiefMessage(messageId: string): Promise<void> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId) return;
  patchChiefThreadPending(threadId, (t) => ({ ...t, pending: (t.pending ?? []).filter((p) => p.messageId !== messageId) }));
  addTombstone(threadId, messageId);
  noteLiveWrite(threadId);
  messages.update((prev) => prev.filter((m) => m.id !== messageId));
  try {
    await withdrawChiefMessage(host, teamId, threadId, messageId);
    scheduleBootstrapRefresh();
  } catch (err) {
    removeTombstone(threadId, messageId);
    showToast(t("storeOar.withdrawFailed", { message: errorText(err) }));
    await refreshBootstrapQuiet();
    await loadCurrentMessages();
  }
}

export function startCoordinatorDraft(text: string) {
  settingsOpen.set(false);
  selectView({ kind: "coordinator" });
  coordinatorDraft.set(text);
}

sessionBridge.refreshBootstrapQuiet = refreshBootstrapQuiet;
sessionBridge.connectAndBootstrap = connectAndBootstrap;
