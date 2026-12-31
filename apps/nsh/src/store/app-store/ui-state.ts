import { AppSettings } from "nsh/mobile";
import { getInitialOnboardingStep } from "../../lib/onboarding-steps";
import { isPhone } from "../../lib/phone";
import { animateLayout } from "../../lib/animate-layout";
import { t } from "../../i18n";
import { showToast } from "../../lib/toast";
import { COLOR_SCHEMES, type ColorSchemeId, colorSchemeTheme } from "../../lib/color-schemes";
import { appInfo, batch, Notifications, setColorScheme, setTheme, Storage, signal } from "nsh";
import { isWindowsDesktop, supportsQuitUpdateHandoff } from "../../lib/platform/index";
import { Application, isAvailable, Window } from "nsh/desktop";
import { VersionUpdater } from "cairn/native";
import { checkForUpdate, downloadUpdate, shellInfo } from "nsh/updater";
import { checkUpdateWithFallback, createAppUpdateController, createUpdateCheckScheduler, DEFAULT_RELAUNCH_WATCHDOG_MS, fetchLatestManifestVersion, fetchReleaseNotesBundleForVersion, formatUpdatePercent, IDLE_APP_UPDATE, isSignatureVerificationError, nonEmptyNotes, parseStructuredReleaseNotes, resolveAppUpdateCheckIntervalMs, resolveOnboardingUpdateMode, resolveOrderedUpdaterSources, resolveReleaseChannelLabel, resolveReleasePageUrl, parseAppUpdateOutcome, shouldReportAppUpdateFailure, type AppUpdateApi, type AppUpdateOutcomeSnapshot, type AppUpdateState, type UpdateCheckScheduler, type UpdaterConfigLike, type UpdaterSourceSpec } from "../../lib/app-update";
import nshConfig from "../../../nsh.json";
import { detachThisComputer } from "../../api/this-computer";
import { checkMacPermissions, openMacPermissionPane } from "../../api/cairn-client";
import { sidebarOpen, phoneDrawerOpen, foldedProjects, foldedCoordinator, foldedGroups, settingsOpen, onboardingDue, onboardingOpen, onboardingStep, macPerms, appearanceMode, colorSchemeId, activeProjects, backgroundNotifications, notificationPermission, appZoom } from "./state";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { notifyClientTechnicalFailure } from "../../lib/client-error-report";
import {
  isQuestionCollapsed as readPendingCollapsed,
  setQuestionCollapsed as writePendingCollapsed,
} from "../../lib/pending-question";

export type PhoneRootTab = "chat" | "tasks" | "tabs";

export const phoneRootTab = signal<PhoneRootTab>("chat");

export function setPhoneRootTab(tab: PhoneRootTab) {
  phoneRootTab.set(tab);
}

const collapsedQuestionVersion = signal(0);

export function isQuestionCollapsed(requestId: string): boolean {
  collapsedQuestionVersion();
  return readPendingCollapsed(requestId);
}

export function setQuestionCollapsed(requestId: string, collapsed: boolean): void {
  writePendingCollapsed(requestId, collapsed);
  collapsedQuestionVersion.update((v) => v + 1);
}

export function clearCollapsedQuestion(requestId: string): void {
  setQuestionCollapsed(requestId, false);
}

const APPEARANCE_KEY = STORAGE_KEYS.APPEARANCE;

const COLOR_SCHEME_KEY = STORAGE_KEYS.COLOR_SCHEME;

export function applyAppearance(mode: "system" | "light" | "dark") {
  appearanceMode.set(mode);
  setColorScheme(mode);
  void Storage.setItem(APPEARANCE_KEY, mode).catch(() => {});
}

export function applyColorScheme(id: ColorSchemeId) {
  colorSchemeId.set(id);
  setTheme(colorSchemeTheme(id));
  void Storage.setItem(COLOR_SCHEME_KEY, id).catch(() => {});
}

export async function loadLook() {
  if (isWindowsDesktop() || isPhone) {
    setTheme(colorSchemeTheme("graphite"));
  }
  const [mode, scheme] = await Promise.all([
    Storage.getItem(APPEARANCE_KEY).catch(() => null),
    Storage.getItem(COLOR_SCHEME_KEY).catch(() => null),
  ]);
  if (mode === "light" || mode === "dark") {
    appearanceMode.set(mode);
    setColorScheme(mode);
  }
  const known = COLOR_SCHEMES.find((s) => s.id === scheme);
  if (known && known.id !== "graphite") {
    colorSchemeId.set(known.id);
    setTheme(colorSchemeTheme(known.id));
  }
}

export async function refreshMacPerms() {
  macPerms.set(await checkMacPermissions());
}

export const ONBOARD_KEY = STORAGE_KEYS.ONBOARDING_DONE;

export async function readOnboardingDue(): Promise<boolean> {
  const done = await Storage.getItem(ONBOARD_KEY).catch(() => "1");
  const due = done !== "1";
  onboardingDue.set(due);
  return due;
}

export function openOnboarding(initialStep?: number) {
  batch(() => {
    settingsOpen.set(false);
    onboardingStep.set(initialStep ?? getInitialOnboardingStep(isPhone, true));
    onboardingOpen.set(true);
  });
  void refreshMacPerms();
}

export function closeOnboarding(markDone = true) {
  batch(() => {
    onboardingOpen.set(false);
    if (markDone) onboardingDue.set(false);
  });
  if (markDone) {
    void Storage.setItem(ONBOARD_KEY, "1").catch(() => {});
  }
  const update = appUpdateState();
  if (update.phase === "ready" && update.version) {
    showToast(t("storeUi.updateReadyOnboarding", { version: update.version }), {
      tone: "ok",
      action: { label: t("storeUi.restartNow"), testID: "toast-update-relaunch", onPress: () => void relaunchIntoUpdate() },
    });
  }
}

export function foldAllProjects(folded: boolean) {
  animateLayout("fold");
  const next: Record<string, boolean> = {};
  for (const p of activeProjects()) next[p.id] = folded;
  foldedProjects.set(next);
}

export function toggleSidebar() {
  sidebarOpen.update((v) => !v);
}

export function openPhoneDrawer() {
  animateLayout("fold");
  phoneDrawerOpen.set(true);
}

export function closePhoneDrawer() {
  if (!phoneDrawerOpen()) return;
  animateLayout("fold");
  phoneDrawerOpen.set(false);
}

export function togglePhoneDrawer() {
  animateLayout("fold");
  phoneDrawerOpen.update((v) => !v);
}

export function toggleProjectFold(projectId: string) {
  animateLayout("fold");
  foldedProjects.update((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
}

export function toggleCoordinatorFold() {
  animateLayout("fold");
  foldedCoordinator.update((prev) => !prev);
}

export function toggleGroupFold(groupName: string) {
  animateLayout("fold");
  foldedGroups.update((prev) => ({ ...prev, [groupName]: !prev[groupName] }));
}

const NOTIFICATIONS_KEY = STORAGE_KEYS.NOTIFICATIONS;

export async function loadNotificationPrefs() {
  const stored = await Storage.getItem(NOTIFICATIONS_KEY).catch(() => null);
  backgroundNotifications.set(stored !== "off");
  await refreshNotificationPermission();
}

export async function refreshNotificationPermission() {
  if (!isAvailable) return;
  notificationPermission.set(await Notifications.permission().catch(() => "unavailable" as const));
}

export async function setBackgroundNotifications(on: boolean) {
  backgroundNotifications.set(on);
  void Storage.setItem(NOTIFICATIONS_KEY, on ? "on" : "off").catch(() => {});
  if (on && notificationPermission() === "default") {
    notificationPermission.set(await Notifications.requestPermission().catch(() => "unavailable" as const));
  }
}

export async function openNotificationSettings() {
  if (isPhone) await AppSettings.open().catch(() => showToast(t("phone.openSettingsFailed")));
  else await openMacPermissionPane("notifications");
}

const ZOOM_KEY = STORAGE_KEYS.ZOOM;

export const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5] as const;

function applyZoom(scale: number) {
  appZoom.set(scale);
  void Storage.setItem(ZOOM_KEY, String(scale)).catch(() => {});
}

export function stepZoom(direction: 1 | -1) {
  const steps = ZOOM_STEPS as readonly number[];
  const at = steps.indexOf(appZoom());
  const next = steps[Math.min(steps.length - 1, Math.max(0, (at < 0 ? 2 : at) + direction))];
  if (next !== undefined && next !== appZoom()) applyZoom(next);
}

export function resetZoom() {
  if (appZoom() !== 1) applyZoom(1);
}

export async function loadZoom() {
  try {
    const stored = Number(await Storage.getItem(ZOOM_KEY));
    if ((ZOOM_STEPS as readonly number[]).includes(stored) && stored !== 1) {
      appZoom.set(stored);
    }
  } catch {
    appZoom.set(1);
  }
}

export function isDevelopmentBuild(): boolean {
  try {
    return appInfo().development;
  } catch {
    return false;
  }
}

export function getAppVersionInfo() {
  try {
    return shellInfo();
  } catch {
    return { version: "0.1.0", build: 1, nshVersion: "0.11.1", packages: false };
  }
}

const APP_VERSION_KEY = STORAGE_KEYS.APP_VERSION;
const UPDATED_META_KEY = STORAGE_KEYS.UPDATED_META;

export interface UpdatedReleaseMeta {
  version: string;
  notes: string | null;
  notesZh?: string | null;
}

export const updatedTo = signal<string | null>(null);
export const updatedMeta = signal<UpdatedReleaseMeta | null>(null);
export const updatedNotesLoading = signal(false);
export const changelogOpen = signal(false);

export function openChangelogWindow() {
  changelogOpen.set(true);
  const win = Window.get("changelog");
  if (win) {
    win.restore();
    win.focus();
  }
}

export function closeChangelogWindow() {
  changelogOpen.set(false);
}

const configuredUpdaterConfig = (): UpdaterConfigLike | null => {
  const raw = (nshConfig as { updater?: UpdaterConfigLike }).updater;
  return raw ?? null;
};

const configuredUpdaterUrl = () => {
  const raw = configuredUpdaterConfig()?.url;
  return typeof raw === "string" ? raw : null;
};

export const configuredUpdaterManifestUrls = (): string[] =>
  resolveOrderedUpdaterSources(configuredUpdaterConfig()).map((source) => source.url);

export const appReleaseChannel = (): "Canary" | "Stable" => resolveReleaseChannelLabel(configuredUpdaterUrl());
export const appReleasePageUrl = (): string => resolveReleasePageUrl(configuredUpdaterUrl());

function saveUpdatedMeta(meta: UpdatedReleaseMeta) {
  void Storage.setItem(UPDATED_META_KEY, JSON.stringify(meta)).catch(() => {});
}

async function readUpdatedMeta(): Promise<UpdatedReleaseMeta | null> {
  try {
    const raw = await Storage.getItem(UPDATED_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UpdatedReleaseMeta>;
    if (typeof parsed.version !== "string" || !parsed.version) return null;
    const notesZh = nonEmptyNotes(parsed.notesZh);
    return {
      version: parsed.version,
      notes: typeof parsed.notes === "string" ? parsed.notes : null,
      ...(notesZh ? { notesZh } : {}),
    };
  } catch {
    return null;
  }
}

export function clearUpdatedNotice() {
  updatedTo.set(null);
  updatedMeta.set(null);
  updatedNotesLoading.set(false);
}

export async function noteAppVersion(version = getAppVersionInfo().version) {
  if (!version) return;
  const last = await Storage.getItem(APP_VERSION_KEY).catch(() => null);
  if (last === version) return;
  if (last && onboardingDue() !== true && !onboardingOpen()) {
    const meta = await readUpdatedMeta();
    const matched = meta && meta.version === version ? meta : { version, notes: null };
    updatedMeta.set(matched);
    updatedTo.set(version);
    const manifestUrls = configuredUpdaterManifestUrls();
    if (
      manifestUrls.length > 0 &&
      (!matched.notes || parseStructuredReleaseNotes(matched.notes).length === 0 || !nonEmptyNotes(matched.notesZh))
    ) {
      updatedNotesLoading.set(true);
      void fetchReleaseNotesBundleForVersion(manifestUrls, version)
        .then((bundle) => {
          if (!bundle || updatedTo() !== version) return;
          const notes = bundle.notes ?? matched.notes ?? null;
          const notesZh = nonEmptyNotes(bundle.notesZh) ?? nonEmptyNotes(matched.notesZh);
          const hydrated: UpdatedReleaseMeta = {
            version,
            notes,
            ...(notesZh ? { notesZh } : {}),
          };
          saveUpdatedMeta(hydrated);
          updatedMeta.set(hydrated);
        })
        .finally(() => {
          if (updatedTo() === version) updatedNotesLoading.set(false);
        });
    }
  }
  void Storage.setItem(APP_VERSION_KEY, version).catch(() => {});
}

const appUpdateState = signal<AppUpdateState>(IDLE_APP_UPDATE);
const appUpdateManualFailure = signal(false);
const appUpdateLastOutcomeSignal = signal<AppUpdateOutcomeSnapshot | null>(null);
let activeUpdateSource: UpdaterSourceSpec | null = null;
let lastFailedDownloadSourceId: string | null = null;
let preferredCheckSourceId: string | null = null;
let activeUpdateCheckManual = false;
const appUpdateApi: AppUpdateApi = {
    peekLatestVersion: async (signal) => {
      const latest = await fetchLatestManifestVersion(resolveOrderedUpdaterSources(configuredUpdaterConfig()), signal);
      if (latest) {
        preferredCheckSourceId = latest.sourceId;
        return latest.version;
      }
      return null;
    },
    check: async () => {
      const configured = resolveOrderedUpdaterSources(configuredUpdaterConfig());
      const preferred = preferredCheckSourceId;
      preferredCheckSourceId = null;
      const sources =
        preferred && configured.length > 1
          ? [
              ...configured.filter((source) => source.id === preferred),
              ...configured.filter((source) => source.id !== preferred),
            ]
          : lastFailedDownloadSourceId && configured.length > 1
            ? [
                ...configured.filter((source) => source.id !== lastFailedDownloadSourceId),
                ...configured.filter((source) => source.id === lastFailedDownloadSourceId),
              ]
            : configured;
      const res = await checkUpdateWithFallback(
        (opts) => (opts?.channel ? checkForUpdate({ channel: opts.channel }) : checkForUpdate()),
        { sources },
      );
      activeUpdateSource = res.source;
      if (res.update && !nonEmptyNotes(res.update.notesZh)) {
        const urls = res.source ? [res.source.url, ...configuredUpdaterManifestUrls()] : configuredUpdaterManifestUrls();
        const bundle = await fetchReleaseNotesBundleForVersion(urls, res.update.version).catch(() => null);
        const zh = nonEmptyNotes(bundle?.notesZh);
        if (zh) return { ...res.update, notesZh: zh };
      }
      return res.update;
    },
    download: async (onProgress, signal) => {
      try {
        await downloadUpdate(onProgress, { signal });
        lastFailedDownloadSourceId = null;
      } catch (err) {
        if (
          activeUpdateSource &&
          !(err instanceof Error && err.name === "AbortError") &&
          !isSignatureVerificationError(err)
        ) {
          lastFailedDownloadSourceId = activeUpdateSource.id;
        }
        throw err;
      }
    },
    prepareGeneration: async (version) => {
      if (isWindowsDesktop()) {
        const root = await VersionUpdater.currentInstallRoot();
        const staged = await VersionUpdater.stageAndActivate(root, version, "", 20_000);
        return { generation: staged.generation };
      }
      if (typeof VersionUpdater.verifyDownloadedArchive === "function") {
        await VersionUpdater.verifyDownloadedArchive();
      }
      return { generation: version };
    },
    launchStaged: async (input) => {
      const root = await VersionUpdater.currentInstallRoot();
      await Promise.race([
        Promise.resolve().then(() => detachThisComputer()).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
      await VersionUpdater.launchStaged(root, input.generation, "");
    },
    quitApp: () => {
      Application.quit();
    },
    scheduleQuitHandoff: async () => {
      if (!supportsQuitUpdateHandoff()) return;
      try {
        const root = await VersionUpdater.currentInstallRoot();
        await VersionUpdater.scheduleQuitHandoff(root);
      } catch {
      }
    },
    markBootHealthy: async () => {
      try {
        const root = await VersionUpdater.currentInstallRoot();
        return await VersionUpdater.markBootHealthy(root);
      } catch {
        return false;
      }
    },
    readLastUpdateResult: async () => {
      try {
        const root = await VersionUpdater.currentInstallRoot();
        const raw = await VersionUpdater.lastUpdateResultJson(root);
        return raw ? parseAppUpdateOutcome(raw) : null;
      } catch {
        return null;
      }
    },
    shouldBackOff: async (version, cooldownMs) => {
      try {
        const root = await VersionUpdater.currentInstallRoot();
        return await VersionUpdater.shouldBackOff(root, version, cooldownMs);
      } catch {
        return false;
      }
    },
};

const appUpdate = createAppUpdateController(
  appUpdateApi,
  (next) => {
    const prevPhase = appUpdateState().phase;
    if (next.phase !== "failed") appUpdateManualFailure.set(false);
    if ((next.phase === "downloading" || next.phase === "ready") && next.version) {
      const notesZh = nonEmptyNotes(next.notesZh);
      const targetVersion = next.version;
      const fallbackNotes = next.notes ?? null;
      saveUpdatedMeta({
        version: targetVersion,
        notes: fallbackNotes,
        ...(notesZh ? { notesZh } : {}),
      });
      if (!notesZh) {
        void fetchReleaseNotesBundleForVersion(configuredUpdaterManifestUrls(), targetVersion)
          .then((bundle) => {
            const zh = nonEmptyNotes(bundle?.notesZh);
            if (!zh) return;
            saveUpdatedMeta({
              version: targetVersion,
              notes: bundle?.notes ?? fallbackNotes,
              notesZh: zh,
            });
          })
          .catch(() => {});
      }
    }
    if (next.phase === "failed" && next.version !== null) appUpdateManualFailure.set(true);
    if (next.phase === "failed") void refreshAppUpdateLastOutcome();
    appUpdateState.set(next);
    if (
      shouldReportAppUpdateFailure({
        phase: next.phase,
        prevPhase,
        version: next.version,
        error: next.error,
        manual: activeUpdateCheckManual,
      })
    ) {
      const detail = next.error ?? "unknown update error";
      void notifyClientTechnicalFailure({
        source: "update",
        errorSummary: next.version ? `Update to ${next.version} failed: ${detail}` : `App update failed: ${detail}`,
        technicalDetail: detail,
      });
    }
  },
  { relaunchWatchdogMs: DEFAULT_RELAUNCH_WATCHDOG_MS },
);

export const appUpdateSnapshot = () => appUpdateState();
export const appUpdatePhase = () => appUpdateState().phase;
export const appUpdateVersion = () => appUpdateState().version;
export const appUpdateProgress = () => appUpdateState().progress;
export const appUpdateError = () => appUpdateState().error;
export const appUpdateLastOutcome = () => appUpdateLastOutcomeSignal();

export async function refreshAppUpdateLastOutcome(): Promise<void> {
  const reader = appUpdateApi.readLastUpdateResult;
  if (!reader) return;
  const next = await reader().catch(() => null);
  appUpdateLastOutcomeSignal.set(next);
}
export const appUpdateSidebarFailed = () =>
  appUpdateState().phase === "failed" && (appUpdateState().version !== null || appUpdateManualFailure());

export function setAppUpdateStateForTest(next: AppUpdateState) {
  appUpdateState.set(next);
}

export const onboardingMandatoryUpdate = (): { version: string; installing: boolean } | null => {
  const state = appUpdateState();
  const mode = resolveOnboardingUpdateMode({
    onboardingActive: onboardingOpen(),
    phase: state.phase,
    currentVersion: getAppVersionInfo().version || nshConfig.version,
    nextVersion: state.version,
    notes: state.notes,
  });
  if (mode !== "mandatory-banner" || !state.version) return null;
  return { version: state.version, installing: state.phase === "installing" };
};

export async function checkAppUpdate(manual: boolean) {
  const before = appUpdateState();
  if (before.phase === "checking" || before.phase === "downloading" || before.phase === "installing") {
    if (manual) {
      if (before.phase === "downloading") {
        const pct = formatUpdatePercent(before.progress);
        const version = before.version ?? t("storeUi.newVersion");
        showToast(pct ? t("storeUi.downloadingPct", { version, pct }) : t("storeUi.downloading", { version }));
      } else if (before.phase === "installing") {
        showToast(t("storeUi.restarting"));
      }
    }
    return;
  }
  appUpdateScheduler?.clearPendingRetry();
  if (manual) appUpdateScheduler?.resetRetryBurst();
  activeUpdateCheckManual = manual;
  try {
    await appUpdate.check({ manual });
  } finally {
    activeUpdateCheckManual = false;
  }
  const state = appUpdateState();
  appUpdateScheduler?.noteCheckOutcome(state);
  if (!manual) return;
  if (state.phase === "failed") {
    appUpdateManualFailure.set(true);
    showToast(t("storeUi.checkUpdateFailed", { error: state.error ?? "" }), { tone: "error" });
  } else if (state.phase === "idle") {
    showToast(t("storeUi.upToDate"));
  } else if (state.phase === "ready") {
    showToast(t("storeUi.downloadedReady", { version: state.version ?? "" }), {
      tone: "ok",
      action: { label: t("storeUi.restartNow"), testID: "toast-update-relaunch", onPress: () => void relaunchIntoUpdate() },
    });
  }
}

export async function relaunchIntoUpdate() {
  await appUpdate.relaunch();
  const state = appUpdateState();
  if (state.phase === "failed") {
    appUpdateManualFailure.set(true);
    showToast(t("storeUi.relaunchUpdateFailed", { error: state.error ?? "" }), { tone: "error" });
  }
}

export function cancelAppUpdate() {
  appUpdateScheduler?.clearPendingRetry();
  appUpdate.cancel();
}

const APP_UPDATE_FIRST_CHECK_MS = 5000;
const APP_UPDATE_BOOT_HEALTH_COMMIT_MS = 3_000;
let appUpdateScheduler: UpdateCheckScheduler | null = null;

export function startAppUpdateChecks() {
  if (appUpdateScheduler) return;
  void refreshAppUpdateLastOutcome();
  setTimeout(() => {
    void (async () => {
      if (appUpdateApi.markBootHealthy) {
        await appUpdateApi.markBootHealthy().catch(() => false);
      }
      await refreshAppUpdateLastOutcome();
    })();
  }, APP_UPDATE_BOOT_HEALTH_COMMIT_MS);
  const intervalMs = resolveAppUpdateCheckIntervalMs(configuredUpdaterUrl());
  appUpdateScheduler = createUpdateCheckScheduler({
    intervalMs,
    firstCheckMs: APP_UPDATE_FIRST_CHECK_MS,
    onCheck: () => void checkAppUpdate(false),
  });
  appUpdateScheduler.start();
}
