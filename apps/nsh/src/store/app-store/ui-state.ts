import { animateLayout } from "../../lib/animate-layout";
import { showToast } from "../../lib/toast";
import { COLOR_SCHEMES, type ColorSchemeId, colorSchemeTheme } from "../../lib/color-schemes";
import { appInfo, batch, Notifications, platform, setColorScheme, setTheme, Storage, signal } from "nsh";
import { isAvailable } from "nsh/desktop";
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, shellInfo } from "nsh/updater";
import { createAppUpdateController, IDLE_APP_UPDATE, type AppUpdateState } from "../../lib/app-update";
import { stopThisComputer } from "../../api/this-computer";
import { checkMacPermissions, openMacPermissionPane, probeOllama } from "../../api/cairn-client";
import { sidebarOpen, foldedProjects, foldedGroups, settingsOpen, onboardingOpen, onboardingStep, macPerms, ollamaState, appearanceMode, colorSchemeId, activeProjects, backgroundNotifications, notificationPermission, appZoom } from "./state";

const APPEARANCE_KEY = "cairn.appearance";

const COLOR_SCHEME_KEY = "cairn.color-scheme";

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
  } else if (platform.os === "windows") {
    setTheme(colorSchemeTheme(known?.id ?? "graphite"));
  }
}

export async function refreshMacPerms() {
  macPerms.set(await checkMacPermissions());
}

export async function detectOllama(url?: string) {
  const target = (url ?? ollamaState().url).trim() || "http://127.0.0.1:11434";
  ollamaState.update((prev) => ({ ...prev, checking: true, url: target, error: undefined }));
  const res = await probeOllama(target);
  ollamaState.set({ ...res, checking: false });
  return res;
}

const ONBOARD_KEY = "cairn.nsh.onboarding.done";

export async function loadOnboardingFlag() {
  try {
    const done = await Storage.getItem(ONBOARD_KEY);
    if (done === "1") onboardingOpen.set(false);
  } catch {
  }
}

export function openOnboarding() {
  batch(() => {
    settingsOpen.set(false);
    onboardingStep.set(0);
    onboardingOpen.set(true);
  });
  void refreshMacPerms();
  void detectOllama();
}

export function closeOnboarding(markDone = true) {
  onboardingOpen.set(false);
  if (markDone) {
    void Storage.setItem(ONBOARD_KEY, "1").catch(() => {});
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

export function toggleProjectFold(projectId: string) {
  animateLayout("fold");
  foldedProjects.update((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
}

export function toggleGroupFold(groupName: string) {
  animateLayout("fold");
  foldedGroups.update((prev) => ({ ...prev, [groupName]: !prev[groupName] }));
}

const NOTIFICATIONS_KEY = "cairn.notifications.v1";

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
  await openMacPermissionPane("notifications");
}

const ZOOM_KEY = "cairn.zoom";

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
    return { version: "0.1.0", build: 1, nshVersion: "0.10.0", packages: false };
  }
}

const APP_VERSION_KEY = "cairn.app-version";
export const updatedTo = signal<string | null>(null);

export async function noteAppVersion(version = getAppVersionInfo().version) {
  if (!version) return;
  const last = await Storage.getItem(APP_VERSION_KEY).catch(() => null);
  if (last === version) return;
  if (last) updatedTo.set(version);
  void Storage.setItem(APP_VERSION_KEY, version).catch(() => {});
}

const appUpdateState = signal<AppUpdateState>(IDLE_APP_UPDATE);
const appUpdate = createAppUpdateController(
  {
    check: () => checkForUpdate(),
    download: (onProgress, signal) => downloadUpdate(onProgress, { signal }),
    installAndRestart: async () => {
      await stopThisComputer();
      await installAndRestart();
    },
    installOnQuit: () => installOnQuit(),
  },
  (next) => appUpdateState.set(next),
);

export const appUpdatePhase = () => appUpdateState().phase;
export const appUpdateVersion = () => appUpdateState().version;

export async function checkAppUpdate(manual: boolean) {
  await appUpdate.check();
  if (!manual) return;
  const state = appUpdateState();
  if (state.phase === "failed") showToast("检查更新失败：" + state.error);
  else if (state.phase === "idle") showToast("已是最新版本");
  else if (state.phase === "ready") showToast(`${state.version} 已经下载好，退出再打开就是新版本`, { tone: "ok" });
}

export const relaunchIntoUpdate = () => appUpdate.relaunch();

const APP_UPDATE_FIRST_CHECK_MS = 5000;
const APP_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
let appUpdateTimer: ReturnType<typeof setInterval> | null = null;

export function startAppUpdateChecks() {
  if (appUpdateTimer) return;
  setTimeout(() => void checkAppUpdate(false), APP_UPDATE_FIRST_CHECK_MS);
  appUpdateTimer = setInterval(() => void checkAppUpdate(false), APP_UPDATE_CHECK_INTERVAL_MS);
}
