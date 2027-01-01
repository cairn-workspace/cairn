import { isReadyHostConfig, type SavedHostEntry } from "../../api/types";
import { t } from "../../i18n";
import { isLoginExpired, RequestError } from "../../lib/request-error";
import type { SignInWay } from "../../lib/sign-in";
import { showToast } from "../../lib/toast";
import { clearHostCache, hostCacheKey, readCachedBootstrap, readCachedMessages, readSavedActiveView, reconcileActiveView } from "../../lib/offline-cache";
import { persistBootstrapCache, resetBootstrapCachePersistence } from "./offline-cache";
import { clearHostOutbox, flushOfflineOutboxForHost, hydrateOfflineOutbox, setOutboxFlushedCallback } from "./outbox";
import { flushPendingArtifactNotes, reloadArtifactNotes } from "./artifact-notes";
import { flushMutationOutboxForHost, hydrateMutationOutbox, setMutationOutboxCallbacks } from "./mutation-outbox";
import { batch, Storage } from "nsh";
import { fetchBootstrapIfChanged, fetchRunnerInstallRoutes, loadLocalHostConfig, moveHostData, type MoveHostOptions, pairWithCode, signInWithPassword, signInWithToken, signOutDevice } from "../../api/cairn-client";
import { isLoopbackOrigin } from "../../lib/remote-url";
import { resolveBootstrapTargetOrigin, toMigrationSummary } from "../../features/settings/cloud-migration-form";
import { type BootstrapSnapshot, setLocalHostReattachHandler } from "../../api/http";
import type { HostConfig } from "../../api/types";
import { canUseThisComputer, runTasksHereFor, savedThisComputer, startThisComputer, stopThisComputer } from "../../api/this-computer";
import { hostConfig, selectedHost, savedHosts, switchingHostId, hostSwitchError, connectionState, connectionError, needsPairing, loginExpired, reconnecting, pairingBusy, bootstrapData, activeView, messages, messagesLoading, oarRecords, foldedProjects, clearAllPendingAttachments, computerScreenSessions, selectedMachineId, selectedBrowserMachineId, settingsOpen, onboardingOpen, settingsCache, currentConversationId, serverAccounts, sameView, pendingMachineEnrollments, dismissedEnrollmentIds, enrollmentError, errorText, occupiedServer, lastMigrationSummary, providerOrderOverride, settledQuestions, sessionBridge, activeAccountSwitches, type SignIn } from "./state";
import { resetLocalHostState, startHostEventStream, syncDesktopPresence } from "./local-host";
import { runLocalReattachWithBackoff } from "./local-reattach-backoff";
import { closeWorkerStream, closeHelper, refreshCurrentOarSession, closeCoordinatorStream } from "./oar-streams";
import { syncModelChoiceFromBootstrap } from "./models";
import { refreshPendingMachineEnrollments, resolveDefaultMachineId } from "./machines";
import { disposeAllTaskThreads } from "./task-threads";
import { loadCollapsedQuestions, openOnboarding, readOnboardingDue, resetCollapsedQuestionsState } from "./ui-state";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { onSessionSwitch } from "../../lib/reply-ui/memory";
import { loadCurrentMessages } from "./session-messages";
import { bootstrapEtagByHost, sessionSyncState } from "./session-sync-state";
import { ensureLiveStream, refreshBootstrapQuiet, scheduleBootstrapRefresh, settleBootstrapFlight, setWorkspaceData, stopLiveStream, syncFollowedConversation } from "./sessions";

function sanitizeFallbackUrls(primaryUrl: string, raw: readonly string[] | undefined): string[] {
  const cleanPrimary = primaryUrl.trim().replace(/\/+$/, "");
  const out: string[] = [];
  const seen = new Set<string>([cleanPrimary]);
  for (const item of raw ?? []) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/\/+$/, "");
    if (!clean || seen.has(clean) || isLoopbackOrigin(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(0, 8);
}

function normalizeHostEntry(parsed: Partial<SavedHostEntry>): SavedHostEntry | null {
  if (parsed.source === "this-computer") return savedThisComputer;
  if (!parsed.url || !parsed.token) return null;
  const cleanUrl = parsed.url.replace(/\/+$/, "");
  const fallbackUrls = sanitizeFallbackUrls(cleanUrl, (parsed as Partial<HostConfig>).fallbackUrls);
  return {
    id: parsed.id ?? cleanUrl,
    name: parsed.name ?? cleanUrl,
    url: cleanUrl,
    ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
    token: parsed.token,
    source: parsed.source ?? "paired",
    deviceId: parsed.deviceId,
    environmentId: parsed.environmentId,
    runsTasksHere: parsed.runsTasksHere,
  };
}

function sameHostEntry(a: SavedHostEntry, b: SavedHostEntry): boolean {
  if (a.source === "this-computer" || b.source === "this-computer") return a.source === b.source;
  if (a.environmentId && b.environmentId && a.environmentId === b.environmentId) return true;
  return a.id === b.id || (a.url ?? "").replace(/\/+$/, "") === (b.url ?? "").replace(/\/+$/, "");
}

function mergeHostIntoList(list: readonly SavedHostEntry[], entry: SavedHostEntry): SavedHostEntry[] {
  const stored: SavedHostEntry =
    entry.source === "this-computer" ? savedThisComputer : { ...entry, url: entry.url.replace(/\/+$/, "") };
  const idx = list.findIndex((item) => sameHostEntry(item, stored));
  if (idx === -1) return [...list, stored];
  const prev = list[idx]!;
  const merged =
    stored.source === "this-computer" || prev.source === "this-computer"
      ? stored
      : (() => {
          const fallbackUrls = sanitizeFallbackUrls(stored.url, [
            ...(stored.fallbackUrls ?? []),
            prev.url,
            ...(prev.fallbackUrls ?? []),
          ]);
          return {
            ...stored,
            ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
          };
        })();
  const next = list.slice();
  next[idx] = merged;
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
    if (prev && !sameHostEntry(prev, toStore)) {
      resetCollapsedQuestionsState();
      activeAccountSwitches.set([]);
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
      activeAccountSwitches.set([]);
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

export type { SignIn };

const SIGN_IN: Record<SignInWay, typeof pairWithCode> = {
  password: signInWithPassword,
  code: pairWithCode,
  token: signInWithToken,
};

const requestSignIn = (signIn: SignIn) => SIGN_IN[signIn.way](signIn.url, signIn.secret, signIn.deviceName);

export function signInTo(signIn: SignIn): Promise<boolean> {
  return connectWith(async () => {
    const cfg = await requestSignIn(signIn);
    if (signIn.runTasksHere === true) return { ...cfg, runsTasksHere: true };
    return cfg;
  });
}

export function dismissMigrationSummary(): void {
  lastMigrationSummary.set(null);
}

export async function moveToServer(signIn: SignIn, options?: MoveHostOptions): Promise<boolean> {
  const from = hostConfig();
  if (from?.source !== "this-computer") return false;
  lastMigrationSummary.set(null);
  const keepLocalRunner = options?.enrollLocalRunner !== false;
  const moved = await connectWith(async () => {
    if (options?.bootstrapTarget) {
      const bootstrapOrigin = resolveBootstrapTargetOrigin(signIn.url, options.bootstrapTarget.target);
      const bootstrapToken = signIn.way === "token" ? signIn.secret : "";
      const answer = await moveHostData(from, { url: bootstrapOrigin, token: bootstrapToken }, { ...options, replace: false });
      const resolvedOrigin = answer.targetOrigin ?? bootstrapOrigin;
      const to = await requestSignIn({ ...signIn, url: resolvedOrigin });
      const release = () => (signIn.way === "token" ? Promise.resolve() : signOutDevice(to).catch(() => {}));
      if (answer.moved) {
        lastMigrationSummary.set(toMigrationSummary(resolvedOrigin, answer));
        return keepLocalRunner ? { ...to, runsTasksHere: true } : to;
      }
      occupiedServer.set({ to, content: answer.counts, release, options: { ...options, bootstrapTarget: undefined } });
      return null;
    }
    const to = await requestSignIn(signIn);
    const release = () => (signIn.way === "token" ? Promise.resolve() : signOutDevice(to).catch(() => {}));
    const answer = await moveHostData(from, to, { ...options, replace: false }).catch(async (err: unknown) => {
      await release();
      throw err;
    });
    if (answer.moved) {
      lastMigrationSummary.set(toMigrationSummary(to.url ?? signIn.url, answer));
      return keepLocalRunner ? { ...to, runsTasksHere: true } : to;
    }
    occupiedServer.set({ to, content: answer.counts, release, options });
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
  const keepLocalRunner = target.options?.enrollLocalRunner !== false;
  const moved = await connectWith(async () => {
    const answer = await moveHostData(from, target.to, { ...target.options, replace: true });
    if (!answer.moved) throw new Error(t("storeSessions.serverTooOld"));
    lastMigrationSummary.set(toMigrationSummary(target.to.url ?? "", answer));
    return keepLocalRunner ? { ...target.to, runsTasksHere: true } : target.to;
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
  const stoppingLocal = activeHost?.source === "this-computer";
  if (stoppingLocal) signingOutLocalHost = true;
  try {
    stopLiveStream();
    resetLocalHostState();
    sessionSyncState.activeViewTouched = false;
    if (stoppingLocal) {
      hostConfig.set(null);
      await stopThisComputer().catch(() => {});
    } else if (activeHost?.token) {
      if (activeHost.runsTasksHere) await stopThisComputer().catch(() => {});
      await signOutDevice(activeHost).catch(() => {});
    }
  await Storage.removeItem(STORAGE_KEYS.HOST).catch(() => {});
  if (activeHost) {
    const key = hostCacheKey(activeHost);
    resetBootstrapCachePersistence(key);
    void clearHostCache(key);
    void clearHostOutbox(key);
  }
  if (activeHost && activeHost.source !== "this-computer") await persistSavedHosts(savedHosts().filter((item) => !sameHostEntry(item, activeHost)));
  closeWorkerStream();
  closeCoordinatorStream();
  closeHelper();
  disposeAllTaskThreads();
  onSessionSwitch(null);
  resetCollapsedQuestionsState();
  activeAccountSwitches.set([]);
  batch(() => {
    hostConfig.set(null);
    selectedHost.set(null);
    serverAccounts.set(null);
    settingsCache.set({});
    setWorkspaceData(null);
    sessionSyncState.shownConversation = null;
    sessionSyncState.loadingConversation = null;
    sessionSyncState.loadingToken = null;
    messages.set([]);
    oarRecords.set([]);
    clearAllPendingAttachments();
    pendingMachineEnrollments.set([]);
    dismissedEnrollmentIds.set({});
    enrollmentError.set(null);
    computerScreenSessions.set({});
    selectedBrowserMachineId.set(null);
    connectionState.set("idle");
    connectionError.set(null);
    needsPairing.set(true);
      settingsOpen.set(false);
    });
  } finally {
    if (stoppingLocal) signingOutLocalHost = false;
  }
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
  return { cached, nextView: sessionSyncState.activeViewTouched ? activeView() : reconcileActiveView(savedView, cached) };
}

function applyCachedSnapshot(cached: NonNullable<ReturnType<typeof bootstrapData>>, nextView: ReturnType<typeof activeView>) {
  if (!sessionSyncState.activeViewTouched && !sameView(activeView(), nextView)) activeView.set(nextView);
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
    const resolvedMachine = resolveDefaultMachineId(cached, selectedMachineId());
    if (resolvedMachine !== selectedMachineId()) selectedMachineId.set(resolvedMachine);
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
  if (!sameView(activeView(), nextView) || sessionSyncState.shownConversation) return;
  if (cachedMsgs) {
    messages.set(cachedMsgs);
    sessionSyncState.shownConversation = convId;
  }
  messagesLoading.set(!cachedMsgs);
}

export async function connect(chosen?: SavedHostEntry) {
  let reached = false;
  try {
    const [firstRun] = await Promise.all([readOnboardingDue(), loadCollapsedQuestions()]);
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
    const hostForSync = cfg;
    const cacheKeyForSync = hostCacheKey(cfg);
    if (!bootstrapData()) {
      const snap = await loadCachedSnapshot(cacheKeyForSync, hostForSync.url);
      if (snap) {
        batch(() => applyCachedSnapshot(snap.cached, snap.nextView));
        void loadCurrentMessages();
      }
    }
    await settleBootstrapFlight();
    type ChangedBootstrapSnapshot = Extract<BootstrapSnapshot, { status: "changed" }>;
    let host = cfg;
    let loaded: ChangedBootstrapSnapshot;
    try {
      loaded = await fetchBootstrapIfChanged(host, null);
    } catch (primaryErr) {
      const fallbacks =
        host.source !== "this-computer" && !isLoginExpired(primaryErr)
          ? (host.fallbackUrls ?? [])
          : [];
      let recovered: { host: HostConfig; loaded: ChangedBootstrapSnapshot } | null = null;
      for (const altUrl of fallbacks) {
        const candidate: HostConfig = {
          ...host,
          url: altUrl,
          fallbackUrls: sanitizeFallbackUrls(altUrl, [host.url, ...fallbacks]),
        };
        try {
          const altLoaded = await fetchBootstrapIfChanged(candidate, null);
          recovered = { host: candidate, loaded: altLoaded };
          break;
        } catch (altErr) {
          if (isLoginExpired(altErr)) throw altErr;
        }
      }
      if (!recovered) throw primaryErr;
      host = recovered.host;
      loaded = recovered.loaded;
      selectedHost.set(host);
      hostConfig.set(host);
      await Storage.setItem(STORAGE_KEYS.HOST, JSON.stringify(host)).catch(() => {});
      await upsertSavedHost(host);
    }
    const cacheKey = hostCacheKey(host);
    const data = loaded.data;
    if (loaded.etag !== null) bootstrapEtagByHost.set(cacheKey, loaded.etag);
    stopRetrying();
    if (host.runsTasksHere) void runTasksHereFor(host).catch((err: unknown) => showToast(errorText(err), { tone: "error" }));
    void persistBootstrapCache(cacheKey, data, { immediate: true });
    batch(() => {
      const nextView = reconcileActiveView(activeView(), data);
      if (!sameView(activeView(), nextView)) activeView.set(nextView);
      setWorkspaceData(data, { syncConversation: false });
      if (firstRun && !onboardingOpen()) openOnboarding();
      needsPairing.set(false);
      connectionState.set("connected");
      connectionError.set(null);
      const resolvedMachine = resolveDefaultMachineId(data, selectedMachineId());
      if (resolvedMachine !== selectedMachineId()) selectedMachineId.set(resolvedMachine);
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
        if (item.op.kind !== "rename-project" && item.op.kind !== "move-project-group" && item.op.kind !== "update-artifact-note" && item.op.kind !== "delete-artifact-note") {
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
        if (item.op.kind === "update-artifact-note" || item.op.kind === "delete-artifact-note") {
          showToast(item.op.kind === "update-artifact-note" ? t("annotate.saveFailed") : t("annotate.removeFailed"), { tone: "error" });
          void reloadArtifactNotes(cfg, item.op.teamId);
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
    void flushPendingArtifactNotes(cfg);
    void refreshPendingMachineEnrollments(cfg, data.teamId);
    void loadSavedHosts();
    if (host.source !== "this-computer") {
      const connectedHost = host;
      void fetchRunnerInstallRoutes(connectedHost)
        .then(async (res) => {
          const discovered = res.routes
            .map((route) => route.url)
            .concat(res.tailscale?.state === "ready" && res.tailscale.url ? [res.tailscale.url] : []);
          const nextFallbacks = sanitizeFallbackUrls(connectedHost.url, [
            ...(connectedHost.fallbackUrls ?? []),
            ...discovered,
          ]);
          const prev = connectedHost.fallbackUrls ?? [];
          if (
            nextFallbacks.length === prev.length &&
            nextFallbacks.every((url, idx) => url === prev[idx])
          ) {
            return;
          }
          const updated: HostConfig = { ...connectedHost, fallbackUrls: nextFallbacks };
          if (hostConfig()?.id === connectedHost.id && hostConfig()?.url === connectedHost.url) {
            hostConfig.set(updated);
            await Storage.setItem(STORAGE_KEYS.HOST, JSON.stringify(updated)).catch(() => {});
          }
          await upsertSavedHost(updated);
        })
        .catch(() => {});
    }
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

let localReattachFlight: Promise<HostConfig | null> | null = null;
let signingOutLocalHost = false;
let lastSameOriginProbe: { origin: string; at: number } | null = null;
const SAME_ORIGIN_REATTACH_COOLDOWN_MS = 5_000;

function normalizeOrigin(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

export async function reattachLocalHost(
  staleHost?: HostConfig,
  deps?: {
    start?: () => Promise<HostConfig>;
    force?: boolean;
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    isFatal?: (err: unknown) => boolean;
    onExhausted?: (message: string) => void;
  },
): Promise<HostConfig | null> {
  if (signingOutLocalHost) return null;
  const current = hostConfig();
  if (!current || current.source !== "this-computer") return null;
  const target = staleHost ?? current;
  if (target.source !== "this-computer") return null;
  const targetOrigin = normalizeOrigin(target.url);
  if (staleHost && normalizeOrigin(current.url) !== targetOrigin) return current;
  if (
    !deps?.start &&
    !deps?.force &&
    lastSameOriginProbe !== null &&
    lastSameOriginProbe.origin === targetOrigin &&
    Date.now() - lastSameOriginProbe.at < SAME_ORIGIN_REATTACH_COOLDOWN_MS
  ) {
    return null;
  }
  if (localReattachFlight) return localReattachFlight;
  const startFn = deps?.start ?? startThisComputer;
  localReattachFlight = (async () => {
    try {
      const outcome = await runLocalReattachWithBackoff({
        start: startFn,
        isReady: isReadyHostConfig,
        shouldContinue: () => {
          const latest = hostConfig();
          return !signingOutLocalHost && Boolean(latest && latest.source === "this-computer");
        },
        isFatal: (err) => isLoginExpired(err) || Boolean(deps?.isFatal?.(err)),
        ...(deps?.maxAttempts !== undefined ? { maxAttempts: deps.maxAttempts } : {}),
        ...(deps?.baseDelayMs !== undefined ? { baseDelayMs: deps.baseDelayMs } : {}),
        ...(deps?.maxDelayMs !== undefined ? { maxDelayMs: deps.maxDelayMs } : {}),
        ...(deps?.sleep !== undefined ? { sleep: deps.sleep } : {}),
      });
      if (!outcome.ok) {
        if (!outcome.aborted) {
          if (!deps?.start) lastSameOriginProbe = { origin: targetOrigin, at: Date.now() };
          const msg = outcome.error ? errorText(outcome.error) : t("storeSessions.localStopped");
          if (hostConfig()?.source === "this-computer") connectionError.set(msg);
          deps?.onExhausted?.(msg);
        }
        return null;
      }
      const refreshed = outcome.host;
      const latest = hostConfig();
      if (signingOutLocalHost || !latest || latest.source !== "this-computer") return null;
      const refreshedOrigin = normalizeOrigin(refreshed.url);
      if (normalizeOrigin(latest.url) === refreshedOrigin) {
        if (!deps?.start) lastSameOriginProbe = { origin: refreshedOrigin, at: Date.now() };
        connectionError.set(null);
        return refreshed;
      }
      lastSameOriginProbe = null;
      connectionError.set(null);
      serverAccounts.set(null);
      settingsCache.set({});
      selectedHost.set(refreshed);
      hostConfig.set(refreshed);
      const teamId = bootstrapData()?.teamId;
      if (teamId) {
        ensureLiveStream(refreshed, teamId);
        startHostEventStream();
      }
      return refreshed;
    } finally {
      localReattachFlight = null;
    }
  })();
  return localReattachFlight;
}

setLocalHostReattachHandler((stale) => reattachLocalHost(stale));
sessionBridge.connect = connect;
sessionBridge.connectAndBootstrap = connectAndBootstrap;
sessionBridge.signInTo = signInTo;
sessionBridge.reattachLocalHost = reattachLocalHost;
