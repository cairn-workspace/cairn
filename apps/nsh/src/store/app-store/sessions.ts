import { placeMessage } from "../../lib/message-order";
import { SSE_EVENT_TYPES } from "../../../../../packages/shared/src/protocol/sse";
import { createLiveLink } from "../../lib/live-link";
import { isLoginExpired, needsModel, RequestError } from "../../lib/request-error";
import type { SignInWay } from "../../lib/sign-in";
import type { QuestionAnswer, SettledQuestion } from "../../lib/pending-question";
import { activityLabel } from "../../lib/trace-text";
import { showToast } from "../../lib/toast";
import { type DeepLinkAuthKind, type DeepLinkRoute, formatAuthDoneMessage, parseDeepLink, parseOAuthCallbackEvent } from "../../lib/deep-link";
import { notificationBanner, type NotificationRecordLike, notificationTarget } from "../../lib/notification-banner";
import { hostCacheKey, readCachedBootstrap, readCachedMessages, readSavedActiveView, reconcileActiveView, writeCachedBootstrap, writeCachedMessages, writeSavedActiveView } from "../../lib/offline-cache";
import { batch, Notifications, signal, Storage } from "nsh";
import { isAvailable, Window } from "nsh/desktop";
import { answerChiefQuestion, answerSecretRequest, cancelChiefQuestion, archiveTodo, setTodoAutoContinue, unarchiveTodo, connectTeamStream, deleteTodo, ensureProjectChannel, fetchBootstrap, fetchMessages, followStreamConversations, loadLocalHostConfig, moveHostData, pairWithCode, signInWithPassword, signInWithToken, signOutDevice, retryChiefThread, newClientMessageId, retryFailedTurns, sendConversationMessage, startConversation, stopAndDoneTodo, stopChiefThread } from "../../api/cairn-client";
import type { ActiveView, CairnMessage, HostConfig, MessageArrival } from "../../api/types";
import { canUseThisComputer, runTasksHereFor, savedThisComputer, startThisComputer, stopThisComputer } from "../../api/this-computer";
import { extractMessageText } from "../../lib/format";
import { hostConfig, savedHosts, switchingHostId, hostSwitchError, connectionState, connectionError, needsPairing, loginExpired, reconnecting, pairingBusy, bootstrapData, activeView, messages, messagesLoading, openingConversation, messagesError, sendingMessage, activeRun, traceLocale, liveActivity, liveStreamText, liveStreamThinking, streamConnected, foldedProjects, rightTabs, pendingAttachments, computerScreenSessions, artifacts, artifactStatus, selectedMachineId, settingsOpen, settingsCache, activeTodos, currentConversationId, serverAccounts, recentlyClosed, backgroundNotifications, notificationPermission, sameView, foundMachineId, pendingMachineEnrollments, dismissedEnrollmentIds, enrollmentError, retryingTurn, errorText, withHost, coordinatorDraft, githubCode, sessionBridge, occupiedServer, settledQuestions, messagesKept, modelNeededOpen, onboardingOpen } from "./state";
import { resetLocalHostState, startHostEventStream, syncDesktopPresence } from "./local-host";
import { closeCoordinatorStream, loadCoordinatorRecords } from "./oar-streams";
import { clearAttachments, MAIN_COMPOSER, messageWithAttachments } from "./attachments";
import { loadConversationModel, syncModelChoiceFromBootstrap } from "./models";
import { loadServerAccounts, openMachineEnrollmentFromDeepLink, refreshSelfMachineId, refreshPendingMachineEnrollments } from "./machines";
import { activeTaskTodo, closeTaskTabByTodoId, openTaskTab, openTaskTabIds, outputType, outputs } from "./panels";
import { disposeAllTaskThreads, refreshOpenTaskThreads, reloadErroredTaskThreads, syncOpenTaskThreads } from "./task-threads";
import { loadUnread, noteUnread } from "./unread";
import { noteQueued } from "./waiting-messages";
import { hasEarlierMessages, MESSAGE_PAGE, readConversation } from "./message-history";
import { openOnboarding, refreshNotificationPermission, setBackgroundNotifications, readOnboardingDue } from "./ui-state";
import { loadArtifactsForActiveView, loadSettingsSection, bumpArtifactRequest } from "./settings";
import { STORAGE_KEYS } from "../../lib/storage-keys";

const MESSAGE_REFRESH_RETRY_SLOW_MS = 1_200;
const MESSAGE_REFRESH_RETRY_FAST_MS = 900;
const FOLLOW_RETRY_MS = 2_000;

async function restoreTodo(todoId: string, title: string) {
  const host = hostConfig();
  if (!host) return;
  try {
    await unarchiveTodo(host, todoId);
    showToast(`已恢复「${title}」`, { tone: "ok" });
    await refreshBootstrapQuiet();
  } catch (err) {
    showToast(`「${title}」恢复失败：${errorText(err)}`, { tone: "error" });
  }
}

export async function chooseAutoContinue(todoId: string, on: boolean) {
  if (await withHost("自动继续没有保存", (host) => setTodoAutoContinue(host, todoId, on))) await refreshBootstrapQuiet();
}

export async function runTodoAction(
  todoId: string,
  action: "archive" | "stop-and-done" | "delete",
) {
  const host = hostConfig();
  if (!host) return;
  try {
    if (action === "archive") {
      const title = activeTodos().find((t) => t.id === todoId)?.title ?? "任务";
      await archiveTodo(host, todoId);
      closeTaskTabByTodoId(todoId, { recordClosed: false });
      showToast(`已归档「${title}」`, { tone: "ok", action: { label: "撤销", testID: "task-archive-undo", onPress: () => void restoreTodo(todoId, title) } });
    } else if (action === "stop-and-done") {
      await stopAndDoneTodo(host, todoId);
    } else if (action === "delete") {
      await deleteTodo(host, todoId);
      closeTaskTabByTodoId(todoId, { recordClosed: false });
    }
    await refreshBootstrapQuiet();
  } catch (err) {
    showToast(`操作失败：${errorText(err)}`);
  }
}

export async function stopActiveRun() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const v = activeView();
  try {
    const tid = currentConversationId();
    if (tid) {
      await stopChiefThread(host, teamId, tid);
      activeRun.set(null);
      liveStreamText.set("");
      liveStreamThinking.set(false);
      liveActivity.set("");
    }
  } catch (err) {
    showToast(`停止失败：${errorText(err)}`);
  }
}

export async function retryActiveChief() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const tid = currentConversationId();
  if (!host || !teamId || !tid) return;
  try {
    await retryChiefThread(host, teamId, tid);
  } catch (err) {
    showToast(`重试失败：${errorText(err)}`);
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
  return settleQuestion(requestId, { answers }, "提交失败", (host, teamId, threadId) => answerChiefQuestion(host, teamId, threadId, requestId, answers));
}

export function dismissQuestion(requestId: string) {
  return settleQuestion(requestId, "dismissed", "没能跳过这个问题", (host, teamId, threadId) => cancelChiefQuestion(host, teamId, threadId, requestId));
}

export async function saveSecret(requestId: string, value: string): Promise<{ rejected: boolean; reason: string } | null> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { rejected: false, reason: "还没有连上服务器" };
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
  await withHost("没能跳过", (host, teamId) => answerSecretRequest(host, teamId, { decision: "cancel", requestId }));
  await loadCurrentMessages();
}

let activeStream: { close: () => void; link: ReturnType<typeof createLiveLink>; teamId: string; url: string } | null = null;

let streamConnectionId: string | null = null;

let streamRevision = 0;

let followRetryTimer: ReturnType<typeof setTimeout> | null = null;

let loadingConversation: string | null = null;

let loadingToken: symbol | null = null;

const activeFetchBuffers = new Set<{ convId: string; items: CairnMessage[] }>();

let teamRefreshTimer: ReturnType<typeof setTimeout> | null = null;

let notifListenerBound = false;

let pendingDeepLink: { route: DeepLinkRoute; onFocus?: () => void } | null = null;

function clearFollowRetry() {
  if (followRetryTimer) {
    clearTimeout(followRetryTimer);
    followRetryTimer = null;
  }
}

function keepLoadedMessages(shown: CairnMessage[], latest: CairnMessage[]): CairnMessage[] {
  const overlap = shown.findIndex((m) => m.id === latest[0]?.id);
  return overlap > 0 ? [...shown.slice(0, overlap), ...latest] : latest;
}

function mergeArrivedMessages(server: CairnMessage[], arrived: readonly CairnMessage[]): CairnMessage[] {
  const seen = new Set(server.map((m) => m.id));
  return arrived.filter((m) => !seen.has(m.id)).reduce(placeMessage, server);
}

function setWorkspaceData(data: ReturnType<typeof bootstrapData>, opts?: { syncConversation?: boolean }) {
  const prior = bootstrapData();
  const prevConvId = prior ? currentConversationId() : null;
  if (!data || (prior && (prior.teamId !== data.teamId || prior.user?.id !== data.user?.id))) {
    recentlyClosed.length = 0;
    disposeAllTaskThreads();
    rightTabs.update((tabs) => tabs.filter((t) => t.kind !== "task-thread"));
  }
  bootstrapData.set(data);
  if (!data || activeView().kind === "coordinator") syncModelChoiceFromBootstrap(data, activeView());
  if (!data) foundMachineId.set(null);
  else if (data.teamId && prior?.teamId !== data.teamId) void refreshSelfMachineId(data.teamId);
  if (data) syncOpenTaskThreads(openTaskTabIds());
  if (opts?.syncConversation !== false && prior && data) {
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

export async function refreshBootstrapQuiet() {
  const host = hostConfig();
  if (!host) return;
  try {
    const data = await fetchBootstrap(host);
    setWorkspaceData(data);
    writeCachedBootstrap(hostCacheKey(host), data);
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
  if (opts?.catchUp && convId) {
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
    showToast("找不到这个任务，它可能已被删除");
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
  if (!bootstrapData()) {
    pendingDeepLink = { route: parsed.route, onFocus };
    focusForDeepLink(onFocus);
    return true;
  }
  await applyDeepLinkRoute(parsed.route, onFocus);
  return true;
}

function showNotification(record: NotificationRecordLike | undefined) {
  const banner = notificationBanner(record);
  if (!isAvailable || !banner || !backgroundNotifications()) return;
  if (isWatching(notificationTarget(banner.id)!)) return;
  void Notifications.show(banner).catch(() => refreshNotificationPermission());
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
      reloadErroredTaskThreads(openTaskTabIds());
      void loadUnread();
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
        for (const buf of activeFetchBuffers) {
          if (buf.convId === conversationId) buf.items.push(incoming);
        }
        const incomingText = extractMessageText(incoming.content);
        messages.update((prev) => placeMessage(prev, incoming));
        if (incoming.role === "assistant" && incomingText.trim().length > 0) {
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
      noteUnread(ev.notification as NotificationRecordLike | undefined);
      showNotification(ev.notification as NotificationRecordLike | undefined);
      scheduleBootstrapRefresh();
    },
    onTeamEvent: (event) => {
      if (event.type === SSE_EVENT_TYPES.sessionUpdated) {
        refreshOpenTaskThreads(host, openTaskTabIds());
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
  batch(() => {
    activeView.set(view);
    outputType.set("all");
    closeCoordinatorStream();
    bumpArtifactRequest();
    artifacts.set([]);
    artifactStatus.set("ready");
    messagesError.set(null);
    liveStreamText.set("");
    liveStreamThinking.set(false);
    liveActivity.set("");
    activeRun.set(null);
  });
  void syncFollowedConversation();
  void loadCurrentMessages();
  if (rightTabs().some((t) => t.kind === "outputs" || t.kind === "output-preview")) {
    void loadArtifactsForActiveView();
  }
}


function normalizeHostEntry(parsed: Partial<HostConfig>): HostConfig | null {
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

function sameHostEntry(a: HostConfig, b: HostConfig): boolean {
  if (a.source === "this-computer" || b.source === "this-computer") return a.source === b.source;
  return a.id === b.id || a.url.replace(/\/+$/, "") === b.url.replace(/\/+$/, "");
}

function mergeHostIntoList(list: readonly HostConfig[], entry: HostConfig): HostConfig[] {
  const stored = entry.source === "this-computer" ? savedThisComputer : { ...entry, url: entry.url.replace(/\/+$/, "") };
  const idx = list.findIndex((item) => sameHostEntry(item, stored));
  if (idx === -1) return [...list, stored];
  const next = list.slice();
  next[idx] = stored;
  return next;
}

async function persistSavedHosts(list: readonly HostConfig[]): Promise<void> {
  savedHosts.set([...list]);
  await Storage.setItem(STORAGE_KEYS.HOSTS, JSON.stringify(list)).catch(() => {});
}

export async function loadSavedHosts(): Promise<HostConfig[]> {
  let list: HostConfig[] = [];
  try {
    const raw = await Storage.getItem(STORAGE_KEYS.HOSTS);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const normalized = normalizeHostEntry(item as Partial<HostConfig>);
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

export async function upsertSavedHost(entry: HostConfig): Promise<void> {
  const current = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  await persistSavedHosts(mergeHostIntoList(current, entry));
}

export async function removeSavedHost(id: string): Promise<boolean> {
  const active = hostConfig();
  if (active && (active.id === id || (id === "this-computer" && active.source === "this-computer"))) {
    hostSwitchError.set("不能移除当前正在使用的服务器");
    return false;
  }
  const current = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  const next = current.filter((item) => item.id !== id);
  if (next.length === current.length) return false;
  hostSwitchError.set(null);
  await persistSavedHosts(next);
  return true;
}

export async function switchToSavedHost(id: string): Promise<boolean> {
  if (switchingHostId()) return false;
  const list = savedHosts().length > 0 ? savedHosts() : await loadSavedHosts();
  const target = list.find((item) => item.id === id);
  if (!target) {
    hostSwitchError.set("找不到要切换的服务器");
    return false;
  }
  const prev = hostConfig();
  if (prev && sameHostEntry(prev, target) && connectionState() === "connected") return true;
  switchingHostId.set(target.id);
  hostSwitchError.set(null);
  try {
    const resolved = target.source === "this-computer" ? await startThisComputer() : target;
    await fetchBootstrap(resolved);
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
    showToast(`切换服务器失败：${msg}`, { tone: "error" });
    return false;
  } finally {
    switchingHostId.set(null);
  }
}

async function loadSavedHost(): Promise<HostConfig | null> {
  try {
    const raw = await Storage.getItem(STORAGE_KEYS.HOST);
    if (!raw) return null;
    return normalizeHostEntry(JSON.parse(raw) as Partial<HostConfig>);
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

const announceMove = () => showToast("已迁移到服务器，本机内容已保留", { tone: "ok" });

export async function replaceOccupiedServer(): Promise<boolean> {
  const from = hostConfig();
  const target = occupiedServer();
  if (from?.source !== "this-computer" || !target) return false;
  const moved = await connectWith(async () => {
    const { moved: done } = await moveHostData(from, target.to, true);
    if (!done) throw new Error("服务器版本太旧，先更新它再试。");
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
  if (activeHost && activeHost.source !== "this-computer") {
    await persistSavedHosts(savedHosts().filter((item) => !sameHostEntry(item, activeHost)));
  }
  closeCoordinatorStream();
  disposeAllTaskThreads();
  batch(() => {
    hostConfig.set(null);
    serverAccounts.set(null);
    settingsCache.set({});
    setWorkspaceData(null);
    shownConversation = null;
    loadingConversation = null;
    loadingToken = null;
    messages.set([]);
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
  await connect(hostConfig() ?? undefined);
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

export async function connectAndBootstrap(chosen?: HostConfig) {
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

async function hydrateCachedWorkspace(found: HostConfig) {
  if (bootstrapData()) return;
  const snap = await loadCachedSnapshot(hostCacheKey(found), found.url);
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
  const convId = currentConversationId();
  if (!convId) return;
  const cachedMsgs = await readCachedMessages(convId);
  if (!sameView(activeView(), nextView) || shownConversation) return;
  if (cachedMsgs) {
    messages.set(cachedMsgs);
    shownConversation = convId;
  }
  messagesLoading.set(!cachedMsgs);
}

async function connect(chosen?: HostConfig) {
  let reached = false;
  try {
    const firstRun = await readOnboardingDue();
    const found = chosen ?? (await loadSavedHost()) ?? (await loadLocalHostConfig());
    if (found?.source === "this-computer") hostConfig.set(found);
    if (found) await hydrateCachedWorkspace(found);
    const cfg = found?.source === "this-computer" ? await startThisComputer() : found;
    if (!cfg) {
      batch(() => {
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
    hostConfig.set(cfg);
    const host = cfg;
    const cacheKey = hostCacheKey(host);
    if (!bootstrapData()) {
      const snap = await loadCachedSnapshot(cacheKey, host.url);
      if (snap) {
        batch(() => applyCachedSnapshot(snap.cached, snap.nextView));
        void loadCurrentMessages();
      }
    }
    const data = await fetchBootstrap(host);
    stopRetrying();
    if (host.runsTasksHere) void runTasksHereFor(host).catch((err: unknown) => showToast(errorText(err), { tone: "error" }));
    writeCachedBootstrap(cacheKey, data);
    batch(() => {
      const nextView = reconcileActiveView(activeView(), data);
      if (!sameView(activeView(), nextView)) activeView.set(nextView);
      setWorkspaceData(data, { syncConversation: false });
      void loadUnread();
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
      const stoppedHere = hostConfig()?.source === "this-computer" && err instanceof RequestError;
      connectionError.set(stoppedHere ? "本机服务没有运行" : errorText(err));
      loginExpired.set(isLoginExpired(err));
    });
    if (!loginExpired()) retryLater();
  }
}

let shownConversation: string | null = null;

export async function loadCurrentMessages() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  openingConversation.set(false);
  if (!host) return;
  void loadConversationModel(host, v);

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
    openingConversation.set(true);
    const cached = await readCachedMessages(convId);
    if (!sameView(activeView(), v)) {
      activeFetchBuffers.delete(fetchBuf);
      if (loadingToken === token) {
        loadingConversation = null;
        loadingToken = null;
      }
      return;
    }
    batch(() => {
      openingConversation.set(false);
      hasEarlierMessages.set(false);
      readConversation.set(null);
      messagesLoading.set(!cached);
      messages.set(cached ?? []);
    });
    if (cached) shownConversation = convId;
  }
  messagesError.set(null);
  try {
    const res = await fetchMessages(host, convId, MESSAGE_PAGE);
    if (!sameView(activeView(), v)) return;
    const kept = res.hasEarlier ? keepLoadedMessages(messages(), res.messages) : res.messages;
    readConversation.set(convId);
    if (!reloading || kept === res.messages) hasEarlierMessages.set(res.hasEarlier);
    messages.set(mergeArrivedMessages(kept, fetchBuf.items));
    shownConversation = convId;
    activeRun.set(res.activeRun ?? null);
    void loadCoordinatorRecords(host, convId);
    void writeCachedMessages(convId, res.messages);
  } catch (err) {
    activeRun.set(null);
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
    showToast(`重试失败：${errorText(err)}`);
  } finally {
    retryingTurn.set(false);
  }
}

export async function submitMessage(raw: string, arrival: MessageArrival = "interrupt"): Promise<boolean> {
  const content = messageWithAttachments(MAIN_COMPOSER, raw);
  if (!content) return false;
  const host = hostConfig();
  if (!host) return false;

  const v = activeView();
  sendingMessage.set(true);
  try {
    const convId = currentConversationId();
    const teamId = bootstrapData()?.teamId;
    if (!teamId) return false;
    const clientMessageId = newClientMessageId();
    const localId = `local-${clientMessageId}`;
    const listed = arrival === "queue" && activeRun() ? noteQueued(clientMessageId) : null;
    messages.update((prev) => [...prev, { id: localId, role: "user", content, createdAt: Date.now() }]);
    try {
      const message = { content, clientMessageId, arrival, projectId: v.kind === "project" ? v.projectId : null };
      if (convId) await sendConversationMessage(host, convId, message);
      else await startConversation(host, teamId, message);
    } catch (err) {
      messages.update((prev) => prev.filter((m) => m.id !== localId));
      listed?.();
      throw err;
    }
    if (listed) void refreshBootstrapQuiet().finally(listed);
    clearAttachments(MAIN_COMPOSER);
    if (convId) scheduleBootstrapRefresh();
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
      showToast(`发送失败：${errorText(err)}`);
    }
    return false;
  } finally {
    sendingMessage.set(false);
  }
}

export function startCoordinatorDraft(text: string) {
  settingsOpen.set(false);
  selectView({ kind: "coordinator" });
  coordinatorDraft.set(text);
}

sessionBridge.refreshBootstrapQuiet = refreshBootstrapQuiet;
sessionBridge.connectAndBootstrap = connectAndBootstrap;
