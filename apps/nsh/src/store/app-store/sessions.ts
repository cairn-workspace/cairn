import { t } from "../../i18n";
import { SSE_EVENT_TYPES } from "../../../../../packages/shared/src/protocol/sse";
import { createLiveLink } from "../../lib/live-link";
import { applyTeamEventPatch, createTeamSeqTracker } from "../../lib/bootstrap-patch";
import { matchesTerminalAccountSwitch, reduceActiveAccountSwitches } from "../../lib/account-switch-notice";
import { infraEventToast } from "../../lib/infra-event-toast";
import { activityLabel } from "../../lib/trace-text";
import { showToast } from "../../lib/toast";
import { type DeepLinkAuthKind, type DeepLinkRoute, formatAuthDoneMessage, parseDeepLink, parseOAuthCallbackEvent } from "../../lib/deep-link";
import { deliverNativeNotification, extractNotificationDelivery, type NotificationDeliveryLike, type NotificationRecordLike, notificationTarget } from "../../lib/notification-banner";
import { hostCacheKey, preserveBootstrapHydratedDetails, writeSavedActiveView } from "../../lib/offline-cache";
import { flushOfflineOutboxForHost } from "./outbox";
import { flushPendingArtifactNotes } from "./artifact-notes";
import { flushMutationOutboxForHost } from "./mutation-outbox";
import { batch, Notifications, signal } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { connectTeamStream, fetchBootstrapIfChanged, followStreamConversations, reportNotificationDeliveryFailed } from "../../api/cairn-client";
import type { ActiveView, CairnMessage, HostConfig } from "../../api/types";
import { extractMessageText } from "../../lib/format";
import { applyIncomingStreamMessage, shouldClearActiveRunOnSettledMessage } from "../../lib/thread-ledger";
import { resolveDefaultMachineId } from "./machines";
import { activeAccountSwitches, currentOarSession, hostConfig, bootstrapData, selectedMachineId, settingsMachineId, todoDetails, activeView, viewRequest, messages, messagesError, activeRun, traceLocale, helperSessions, nativeAgents, liveActivity, oarRecords, oarError, liveStreamText, liveStreamThinking, streamConnected, rightTabs, selectionQuote, selectedModelChoice, artifacts, artifactStatus, onboardingOpen, allTodos, currentTodo, currentConversationId, recentlyClosed, backgroundNotifications, notificationPermission, sameView, githubCode, sessionBridge } from "./state";
import { currentPresenceClientId } from "./local-host";
import { closeWorkerStream, closeHelper, scheduleChildrenRefresh, refreshCurrentOarSession, closeCoordinatorStream, loadCoordinatorRecords, getWorkerSessionId, resetWorkerRecordState } from "./oar-streams";
import { syncModelChoiceFromBootstrap } from "./models";
import { handleTopModelsOrganizeEvent } from "./top-models";
import { loadServerAccounts, maybeNotifyRuntimeUpdates, openMachineEnrollmentFromDeepLink, refreshPendingMachineEnrollments } from "./machines";
import { activeTaskTodo, openTaskTab, openTaskTabIds, outputs, pruneVisitedRightTabs } from "./panels";
import { clearTaskThreadSwitchingAccount, disposeAllTaskThreads, refreshOpenTaskThreadChildren, reloadErroredTaskThreads, syncOpenTaskThreads } from "./task-threads";
import { refreshNotificationPermission, setBackgroundNotifications } from "./ui-state";
import { loadArtifactsForActiveView, loadSettingsSection, openSettings, bumpArtifactRequest, clearPendingAppOAuth } from "./settings";
import { persistBootstrapCache } from "./offline-cache";
import { runQuietWorkspaceUpdate, showWorkspace } from "./workspace-moves";
import { draftScopeForView } from "../../lib/composer-drafts";
import { advanceLatestAssistantMessage, onSessionSwitch } from "../../lib/reply-ui/memory";
import { createOarWsMultiplexer, type OarWsMultiplexer, registerHostOarMultiplexer, unregisterHostOarMultiplexer } from "../../lib/oar-ws-multiplexer";
import { FOLLOW_RETRY_MS, activeFetchBuffers, lastLiveWriteByConv, bootstrapEtagByHost, tombstonesByConv, sessionSyncState, noteLiveWrite, tombstonesFor } from "./session-sync-state";

let activeStream: { close: () => void; link: ReturnType<typeof createLiveLink>; mux: OarWsMultiplexer; teamId: string; url: string } | null = null;

let streamConnectionId: string | null = null;

let streamRevision = 0;

let followRetryTimer: ReturnType<typeof setTimeout> | null = null;

let bootstrapFlight: Promise<void> | null = null;

let bootstrapAgain = false;

let teamRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let notifListenerBound = false;
let pendingDeepLink: { route: DeepLinkRoute; onFocus?: () => void } | null = null;

function clearFollowRetry() {
  if (followRetryTimer) {
    clearTimeout(followRetryTimer);
    followRetryTimer = null;
  }
}

export function setWorkspaceData(data: ReturnType<typeof bootstrapData>, opts?: { syncConversation?: boolean }) {
  const prior = bootstrapData();
  const prevConvId = prior ? currentConversationId() : null;
  if (!data || (prior && (prior.teamId !== data.teamId || prior.user?.id !== data.user?.id))) {
    recentlyClosed.length = 0;
    lastLiveWriteByConv.clear();
    tombstonesByConv.clear();
    disposeAllTaskThreads();
    todoDetails.set({});
    rightTabs.update((tabs) => tabs.filter((t) => t.kind !== "task-thread"));
    pruneVisitedRightTabs();
  }
  const nextData = data && prior && prior.teamId === data.teamId && prior.user?.id === data.user?.id ? preserveBootstrapHydratedDetails(prior, data) : data;
  showWorkspace(nextData);
  if (nextData) {
    const resolvedMachine = resolveDefaultMachineId(nextData, selectedMachineId());
    if (resolvedMachine !== selectedMachineId()) selectedMachineId.set(resolvedMachine);
    maybeNotifyRuntimeUpdates(nextData, (machineId) => {
      if (machineId) settingsMachineId.set(machineId);
      openSettings("machines");
    });
  }
  if (!data || activeView().kind === "coordinator" || !selectedModelChoice()) syncModelChoiceFromBootstrap(data, activeView());
  if (data) syncOpenTaskThreads(openTaskTabIds());
  const v = activeView();
  if (v.kind === "worker") {
    const session = currentTodo()?.oarSessionId;
    if (session && session !== getWorkerSessionId()) {
      closeHelper();
      void sessionBridge.loadCurrentMessages();
    }
  } else if (opts?.syncConversation !== false && prior && data) {
    const nextConvId = currentConversationId();
    if (nextConvId && nextConvId !== prevConvId) {
      void syncFollowedConversation(nextConvId);
      if (nextConvId !== sessionSyncState.shownConversation && nextConvId !== sessionSyncState.loadingConversation) {
        void sessionBridge.loadCurrentMessages();
      }
    }
  }
  if (data && pendingDeepLink) {
    const queued = pendingDeepLink;
    pendingDeepLink = null;
    void applyDeepLinkRoute(queued.route, queued.onFocus);
  }
}

export async function settleBootstrapFlight() {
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
      runQuietWorkspaceUpdate(() => setWorkspaceData(snapshot.data));
      void persistBootstrapCache(cacheKey, snapshot.data);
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

export async function syncFollowedConversation(preferredConvId?: string | null, opts?: { catchUp?: boolean }) {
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
    void sessionBridge.loadCurrentMessages();
  }
}

export function scheduleBootstrapRefresh() {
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
    const todo = allTodos().find((t) => t.id === target.id);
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
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps", { force: true })]);
    return;
  }
  if (authKind === "mcp-connector") {
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps", { force: true })]);
    return;
  }
  await Promise.all([refreshBootstrapQuiet(), loadServerAccounts()]);
}

async function applyDeepLinkRoute(route: DeepLinkRoute, onFocus?: () => void): Promise<void> {
  focusForDeepLink(onFocus);
  if (route.kind === "todo") {
    let todo = allTodos().find((t) => t.id === route.todoId);
    if (!todo) {
      await refreshBootstrapQuiet();
      todo = allTodos().find((t) => t.id === route.todoId);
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
    await sessionBridge.signInTo({ way: "code", url: route.url, secret: route.code, deviceName: "Cairn" });
    return;
  }
  await applyAuthOutcomeRoute(route);
}

async function applyAuthOutcomeRoute(
  route: Extract<DeepLinkRoute, { kind: "auth-done" | "auth-error" }>,
): Promise<void> {
  if (route.kind === "auth-done") {
    if (route.authKind === "mcp-connector" || route.authKind === "github-connection") {
      clearPendingAppOAuth(route.connectorId);
    }
    await refreshAuthTarget(route.authKind);
    showToast(formatAuthDoneMessage(route.authKind));
    return;
  }
  if (route.authKind === "mcp-connector" || route.authKind === "github-connection") {
    clearPendingAppOAuth(null);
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
    unregisterHostOarMultiplexer(activeStream.url, activeStream.mux);
    activeStream.link.close();
    activeStream.close();
    activeStream = null;
  }
  streamConnectionId = null;
  streamConnected.set(false);
}

export function ensureLiveStream(host: HostConfig, teamId: string) {
  bindNativeNotifications();
  if (activeStream && activeStream.teamId === teamId && activeStream.url === host.url) {
    void syncFollowedConversation();
    return;
  }
  stopLiveStream();
  const link = createLiveLink(() => void sessionBridge.connect(hostConfig() ?? undefined));
  const seqTracker = createTeamSeqTracker();
  let wsOpen = false;
  let handle: ReturnType<typeof connectTeamStream> | null = null;
  const mux = createOarWsMultiplexer({
    isConnected: () => wsOpen,
    send: (frame) => handle?.send(frame) ?? false,
    reconnectNow: () => handle?.reconnectNow(),
  });
  registerHostOarMultiplexer(host.url, mux);
  handle = connectTeamStream(host, teamId, {
    onStatus: (connected) => {
      wsOpen = connected;
      if (activeStream?.link !== link) return;
      streamConnected.set(connected);
      link.status(connected);
      if (connected) mux.handleConnected();
      else mux.handleDisconnected();
    },
    onOarRecords: (sessionId, records) => {
      if (activeStream?.link !== link) return;
      mux.handleOarRecords(sessionId, records);
    },
    onOarExpired: (sessionId) => {
      if (activeStream?.link !== link) return;
      mux.handleOarExpired(sessionId);
    },
    onHello: (connId, teamSeq) => {
      streamConnectionId = connId;
      const { shouldResync } = seqTracker.onHello(teamSeq);
      if (shouldResync) scheduleBootstrapRefresh();
      void syncFollowedConversation(undefined, { catchUp: true });
      void flushOfflineOutboxForHost(host);
      void flushMutationOutboxForHost(host);
      void flushPendingArtifactNotes(host);
      if (activeView().kind === "worker" && oarError()) void sessionBridge.loadCurrentMessages();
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
        let nextMessages: CairnMessage[] = [];
        messages.update((prev) => {
          nextMessages = applyIncomingStreamMessage(prev, incoming, tombstonesFor(conversationId));
          return nextMessages;
        });
        if (incoming.role === "assistant" && incomingText.trim().length > 0) {
          advanceLatestAssistantMessage(draftScopeForView(activeView()), incoming.id);
          liveActivity.set("");
          liveStreamThinking.set(false);
          liveStreamText.set("");
        }
        if (ev.runSettled === true && shouldClearActiveRunOnSettledMessage(activeRun(), nextMessages, incoming)) {
          activeRun.set(null);
        }
      } else if (type === "step") {
        const step = ev.step as { status?: string } | undefined;
        if (step?.status === "done" || step?.status === "failed" || step?.status === "stopped") {
          activeRun.set(null);
          liveStreamText.set("");
          liveStreamThinking.set(false);
          liveActivity.set("");
          void sessionBridge.loadCurrentMessages();
          scheduleBootstrapRefresh();
        }
      }
    },
    onNotification: (ev) => {
      showNotification(ev.notification as NotificationRecordLike | undefined, extractNotificationDelivery(ev));
      const patched = applyTeamEventPatch(bootstrapData(), ev);
      if (patched.handled) {
        if (patched.changed && patched.next) {
          runQuietWorkspaceUpdate(() => setWorkspaceData(patched.next, { syncConversation: false }));
        }
        return;
      }
      scheduleBootstrapRefresh();
    },
    onTeamEvent: (event) => {
      const seqStatus = seqTracker.observe(event.teamSeq);
      if (seqStatus === "stale") return;
      if (event.type === SSE_EVENT_TYPES.sessionUpdated || event.type === "account_switch") {
        scheduleChildrenRefresh(host);
        refreshCurrentOarSession(host);
        refreshOpenTaskThreadChildren(host, openTaskTabIds());
      }
      if (event.type === "machine_enrollments") void refreshPendingMachineEnrollments(host, teamId);
      if (event.type === SSE_EVENT_TYPES.topModelsOrganize) {
        handleTopModelsOrganizeEvent(event);
        return;
      }
      const oauthOutcome = parseOAuthCallbackEvent(event);
      if (oauthOutcome) {
        void applyAuthOutcomeRoute(oauthOutcome);
        return;
      }
      if (seqStatus === "gap") {
        scheduleBootstrapRefresh();
        return;
      }
      const boot = bootstrapData();
      const toast = infraEventToast(boot, event);
      if (event.type === "account_switch") {
        const nextSwitches = reduceActiveAccountSwitches(activeAccountSwitches(), event, boot);
        batch(() => {
          if (nextSwitches !== activeAccountSwitches()) activeAccountSwitches.set(nextSwitches);
          const curSession = currentOarSession();
          if (curSession && matchesTerminalAccountSwitch(curSession, event)) {
            currentOarSession.set({ ...curSession, switchingAccount: false });
          }
          clearTaskThreadSwitchingAccount(event);
          if (toast) showToast(toast.message, { tone: toast.tone });
        });
      } else if (toast) {
        showToast(toast.message, { tone: toast.tone });
      }
      const patched = applyTeamEventPatch(bootstrapData(), event);
      if (patched.handled) {
        if (patched.changed && patched.next) {
          runQuietWorkspaceUpdate(() => setWorkspaceData(patched.next, { syncConversation: false }));
        }
        if (patched.refreshBootstrap) {
          scheduleBootstrapRefresh();
        }
        return;
      }
      scheduleBootstrapRefresh();
    },
  });
  activeStream = { ...handle, link, mux, teamId, url: host.url };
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

export function selectView(view: ActiveView) {
  sessionSyncState.activeViewTouched = true;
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
  void sessionBridge.loadCurrentMessages();
  if (rightTabs().some((t) => t.kind === "outputs" || t.kind === "output-preview")) {
    void loadArtifactsForActiveView();
  }
}


sessionBridge.refreshBootstrapQuiet = refreshBootstrapQuiet;
