import { followLanguage, loadLanguage } from "./src/store/app-store/language";
import { t } from "./src/i18n";
import { RenameTaskSheet } from "./src/components/RenameTaskSheet";
import { copyThreadLink, openTask, renameCurrentTask, stepTask } from "./src/ui/task-menu";
import { cleanup, effect, fontScale, keymap, lifecycle, mount, platform, signal, untracked, UrlScheme, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Application, currentWindow, focusedWindow, isAvailable, Menu, Tray, Window } from "nsh/desktop";
import trayIcon from "./assets/tray.svg";
import trayAwakeIcon from "./assets/tray-awake.svg";
import { openFind, stepFind } from "./src/components/ConversationFind";
import { ConversationPane, copyConversation, copyLatestReply, focusComposer, modelPickerOpen, toggleVoiceInput } from "./src/components/ConversationPane";
import { OnboardingFlow } from "./src/components/OnboardingFlow";
import { AddProviderSheet } from "./src/components/ProviderChoices";
import { detachThisComputer } from "./src/api/this-computer";
import { PairingView } from "./src/components/PairingView";
import { MediaViewer } from "./src/components/MessageAttachments";
import { RightPanel, RightToolbar } from "./src/components/RightPanel";
import { SearchPalette } from "./src/components/SearchPalette";
import { AccountLoginSheet } from "./src/components/AccountLoginSheet";
import { MachineEnrollmentSheet } from "./src/components/MachineEnrollmentSheet";
import { CreateProjectSheet } from "./src/components/CreateProjectSheet";
import { GithubCodeSheet } from "./src/components/AppsSection";
import { SettingsWindow } from "./src/components/SettingsWindow";
import { ChangelogWindow, UpdatedNotice } from "./src/components/UpdatedNotice";
import { ShortcutsSheet } from "./src/components/ShortcutsSheet";
import { hasNativeControls, NativeDockBadge } from "./src/ui/native-controls";
import { COLLAPSED_ACTIONS_RIGHT, Sidebar, TopActionsCapsule } from "./src/components/Sidebar";
import { TrayPopover } from "./src/components/TrayPopover";
import { openCairnDocs } from "./src/lib/docs-links";
import { disposeKeepAwake, keepAwakeEnabled } from "./src/lib/keep-awake";
import { rightSlide, sidebarSlide } from "./src/ui/panel-slide";
import { SlidingPanel } from "./src/ui/sliding-panel";
import { TooltipZoom } from "./src/ui/native-tooltip";
import { MAIN_WINDOW_MIN_SIZE, mainWindowPanelBounds, zoomSurfaceStyle } from "./src/lib/window-layout";
import { WINDOW_BACKDROP } from "./src/ui/surface-tokens";
import { desktopWindowTitleBar } from "./src/ui/window-title-bar";
import { ConnectionNotice } from "./src/components/ConnectionNotice";
import { PopoverRoot } from "./src/ui/anchored-popover";
import { NoticeCorner, ToastBanner } from "./src/components/ToastBanner";
import { loadSystemIcons } from "./src/lib/system-icons";
import { turnOffAutomaticWindowAnimation } from "./src/lib/window-animation";
import { trayMenuItems, trayWaitingCount } from "./src/lib/tray-menu";
import { closeBehavior, loadCloseBehavior, resolveApplicationQuitMode, resolveMainWindowCloseAction } from "./src/lib/close-behavior";
import { loadVoicePrefs } from "./src/lib/voice-prefs";
import { loadVoiceVocab } from "./src/lib/voice-vocab";
import {
  activeRightTabId,
  backgroundNotifications,
  bootstrapData,
  closeRightTab,
  connectionState,
  createProjectOpen,
  currentConversationId,
  hostTrayState,
  localRunnerManaged,
  notificationPermission,
  restoreRightTab,
  runnerStateLabel,
  startHostEventStream,
  startPresenceHeartbeat,
  stopHostEventStream,
  stopPresenceHeartbeat,
  syncDesktopPresence,
  toggleLocalRunner,
  loadSavedHosts,
  switchRightTab,
  selectRightTabNumber,
  checkAppUpdate,
  noteAppVersion,
  startAppUpdateChecks,
  connectAndBootstrap,
  reconnect,
  foldAllProjects,
  activeView,
  appZoom,
  loadLook,
  loadNotificationPrefs,
  loadManualUnread,
  loadServerAccounts,
  loadZoom,
  loadLastSettingsSection,
  loadProjectOrder,
  goBack,
  goForward,
  handleDeepLink,
  loadSettingsSection,
  refreshBootstrapQuiet,
  refreshNotificationPermission,
  settingsOpen,
  settingsSection,
  shortcutsOpen,
  traceLocale,
  resetZoom,
  stepZoom,
  modelNeededOpen,
  needsPairing,
  openNewTab,
  onboardingDue,
  onboardingOpen,
  openSettings,
  openOnboarding,
  rightExpanded,
  rightOpen,
  rightWidth,
  searchOpen,
  selectView,
  setRightTab,
  sidebarOpen,
  sidebarLaidWidth,
  sidebarWidth,
  toggleRightPanel,
  tasksBySection,
  toggleSidebar,
  toggleTrayPopover,
  widgetHeights,
  keepOpenTask,
  pickAndUploadFiles,
} from "./src/store/app-store";

import { PhoneMenu } from "./src/mobile/PhoneMenu";
import { PhoneShell } from "./src/mobile/PhoneShell";
import { isPhone, usePhoneTextSize } from "./src/lib/phone";

const isMac = platform.os === "macos";

function refreshOnReturn() {
  let away = false;
  effect(() => {
    const state = lifecycle();
    if (state === "active" && away) {
      void refreshBootstrapQuiet();
      void refreshNotificationPermission();
      if (settingsOpen() && settingsSection() === "apps") void loadSettingsSection("apps");
    }
    away = state !== "active";
  });
}

function closeTabOrWindow() {
  const focusedId = focusedWindow()?.id;
  if (isAvailable && focusedId && focusedId !== "main") return Menu.perform("close");
  if (searchOpen()) searchOpen.set(false);
  else if (rightOpen() && !needsPairing() && !onboardingOpen()) closeRightTab(activeRightTabId());
  else if (isAvailable) Menu.perform("close");
}

const DIVIDER_PX = 1;
const NOTICE_GAP = 10;
const CLOSED_PANEL_ACTIONS = 54;
const NOTICE_LEAST = 260;
const TITLE_ROOM = 140;

function Workspace() {
  sidebarSlide.follow();
  rightSlide.follow();
  void turnOffAutomaticWindowAnimation();
  void loadSystemIcons();
  void connectAndBootstrap();
  effect(() => {
    if (lifecycle() === "active") untracked(() => void reconnect());
  });
  void loadProjectOrder();
  void loadZoom();
  void loadLook();
  followLanguage();
  void loadManualUnread();
  void loadLastSettingsSection();
  void loadVoicePrefs();
  void loadVoiceVocab();
  void loadNotificationPrefs();
  void loadSavedHosts();
  void widgetHeights.load();
  void loadServerAccounts();
  void noteAppVersion();
  startAppUpdateChecks();
  startHostEventStream();
  effect(() => {
    if (connectionState() === "connected") {
      startPresenceHeartbeat();
      cleanup(stopPresenceHeartbeat);
    } else {
      stopPresenceHeartbeat();
    }
  });
  effect(() => {
    const conn = connectionState();
    const open = mainWindowOpen();
    const state = lifecycle();
    const convId = currentConversationId();
    const notify = backgroundNotifications();
    const perm = notificationPermission();
    if (conn !== "connected") return;
    untracked(() => {
      void syncDesktopPresence({
        mainWindowOpen: open,
        windowFocused: state === "active",
        sleeping: false,
        canNotify: notify && perm !== "denied",
      });
    });
    void convId;
  });

  const gettingReady = () =>
    onboardingDue() !== false && !onboardingOpen() && !needsPairing() && !["connected", "error"].includes(connectionState());

  const railWidth = signal(rightWidth());
  const inWorkspace = () => !needsPairing() && !onboardingOpen() && !gettingReady();
  const noticePlace = () => {
    if (!inWorkspace()) return {};
    if (rightExpanded()) return { below: true };
    const right = rightOpen() ? railWidth() + DIVIDER_PX + NOTICE_GAP : CLOSED_PANEL_ACTIONS + currentWindow().titleBar().right;
    const side = sidebarOpen() ? sidebarWidth() : COLLAPSED_ACTIONS_RIGHT;
    return { right, room: Math.max(NOTICE_LEAST, rootSize().width - side - right - TITLE_ROOM) };
  };
  const rootSize = signal({ width: 1280, height: 820 });
  effect(() => {
    if (needsPairing() || onboardingOpen() || searchOpen()) return;
    const next = () => switchRightTab(1);
    const previous = () => switchRightTab(-1);
    const bindings: Record<string, () => void> = {
      "mod+f": openFind,
      "mod+t": openNewTab,
      "mod+shift+t": restoreRightTab,
      "mod+shift+a": () => searchOpen.set("tabs"),
      "ctrl+shift+`": () => setRightTab("terminal"),
    };
    if (rightOpen()) {
      bindings["mod+w"] = closeTabOrWindow;
      for (const key of ["mod+alt+right", "ctrl+tab", "mod+shift+]", "ctrl+pagedown"]) bindings[key] = next;
      for (const key of ["mod+alt+left", "ctrl+shift+tab", "mod+shift+[", "ctrl+pageup"]) bindings[key] = previous;
      for (let n = 1; n <= 9; n++) bindings[`mod+${n}`] = () => selectRightTabNumber(n);
    }
    cleanup(keymap.bind(bindings, { when: "always", overFocused: true }));
  });

  const unbindKeys = keymap.bind({
    "mod+,": () => openSettings(),
    "mod+/": () => shortcutsOpen.update((v) => !v),
    "mod+plus": () => stepZoom(1),
    "mod+shift+plus": () => stepZoom(1),
    "mod+minus": () => stepZoom(-1),
    "mod+0": resetZoom,
    "mod+n": startNewConversation,
    "mod+l": focusComposer,
    "mod+alt+r": renameCurrentTask,
    "mod+alt+up": () => stepTask(-1),
    "mod+alt+down": () => stepTask(1),
    "mod+[": goBack,
    "mod+]": goForward,
    "mod+k": () => searchOpen.update((v) => (v ? false : "all")),
    "mod+shift+c": copyLatestReply,
    "mod+shift+k": () => void pickAndUploadFiles(),
    "mod+shift+d": toggleVoiceInput,
    "mod+shift+m": () => modelPickerOpen.update((v) => !v),
    "mod+shift+s": () => toggleTrayPopover(null),
    "mod+\\": () => toggleSidebar(),
    "mod+.": () => toggleRightPanel(),
    "alt+shift+mod+t": () => setRightTab("tasks"),
    "alt+shift+mod+o": () => setRightTab("outputs"),
    "alt+shift+mod+b": () => setRightTab("browser"),
    "alt+shift+mod+c": () => setRightTab("computers"),
    "alt+shift+mod+m": () => setRightTab("memory"),
  }, { when: "always", overFocused: true });
  cleanup(unbindKeys);
  cleanup(keymap.bind({ escape: () => searchOpen() && searchOpen.set(false) }));

  const panelBounds = () => mainWindowPanelBounds(rootSize().width, { sidebarVisible: sidebarSlide.mounted(), rightVisible: rightSlide.mounted() });

  return (
    <TooltipZoom.Provider value={appZoom}>
    <If when={hasNativeControls}>
      <NativeDockBadge label={trayWaitingCount(tasksBySection()) > 0 ? String(trayWaitingCount(tasksBySection())) : ""} style={{ position: "absolute", width: 0, height: 0 }} />
    </If>
    <View
      testID="workspace-root"
      class="flex-1"
      onLayout={(e) => rootSize.set(e.bounds.size)}
      style={zoomSurfaceStyle(appZoom())}
    >
      <PopoverRoot>
      <If when={isPhone && needsPairing()}>
        <PairingView />
      </If>

      <If when={isPhone ? (!needsPairing() && onboardingOpen()) : (needsPairing() || onboardingOpen())}>
        <OnboardingFlow />
      </If>

      <If when={gettingReady()}>
        <View testID="first-run-wait" class="flex-1 bg-onboard-bg" />
      </If>

      <If when={isPhone && inWorkspace()}>
        <PhoneShell />
      </If>

      <If when={!isPhone && inWorkspace()}>
        <View class={`flex-1 ${sidebarSlide.arriving() || rightSlide.arriving() ? "bg-background" : ""}`}>
          <ResizablePanelGroup
            axis="horizontal"
            handleClass="w-[2px] bg-transparent"
            handleAccessibilityLabel={t("menubar.resizePanels")}
            class="flex-1"
          >
            <ResizablePanel
              visible={sidebarSlide.mounted()}
              size={sidebarWidth()}
              minSize={panelBounds().sidebarMin}
              maxSize={panelBounds().sidebarMax}
              onResize={(e) => sidebarWidth.set(e.size)}
              style={{ zIndex: sidebarSlide.moving() ? 1 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                onLayout={(e) => {
                  if (e.bounds.size.width > 0) sidebarLaidWidth.set(e.bounds.size.width);
                }}
              >
                <SlidingPanel slide={sidebarSlide} side="left" width={sidebarLaidWidth()}>
                  <Sidebar />
                </SlidingPanel>
              </View>
            </ResizablePanel>

            <ResizablePanel visible={!rightExpanded()} minSize={panelBounds().centerMin} style={{ overflow: "visible" }}>
              <View
                class="flex-1"
                style={{
                  marginLeft: sidebarSlide.leaving() ? -(sidebarLaidWidth() + DIVIDER_PX) : 0,
                  marginRight: rightSlide.leaving() ? -(railWidth() + DIVIDER_PX) : 0,
                }}
              >
                <ConversationPane />
              </View>
            </ResizablePanel>

            <ResizablePanel
              visible={rightSlide.mounted()}
              size={rightExpanded() ? undefined : rightWidth()}
              minSize={panelBounds().rightMin}
              maxSize={rightExpanded() ? undefined : panelBounds().rightMax}
              onResize={(e) => {
                if (!rightExpanded()) rightWidth.set(e.size);
              }}
              style={{ zIndex: rightSlide.moving() ? 1 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                onLayout={(e) => {
                  if (e.bounds.size.width > 0) railWidth.set(e.bounds.size.width);
                }}
              >
                <SlidingPanel slide={rightSlide} side="right" width={railWidth()}>
                  <RightPanel />
                </SlidingPanel>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
        <TopActionsCapsule />
        <RightToolbar width={railWidth() - (rightExpanded() && !sidebarOpen() ? COLLAPSED_ACTIONS_RIGHT + 64 : 0)} />
      </If>

      <MediaViewer width={rootSize().width} height={rootSize().height} />

      <SearchPalette onNewConversation={startNewConversation} />

      <NoticeCorner {...noticePlace()}>
        <If when={inWorkspace()}>
          <ConnectionNotice />
          <UpdatedNotice />
        </If>
        <ToastBanner />
      </NoticeCorner>

      <CreateProjectSheet />
      <If when={!settingsOpen() && !onboardingOpen() && !createProjectOpen()}>
        <GithubCodeSheet />
      </If>
      <AddProviderSheet
        window="main"
        title={t("menubar.modelNeeded")}
        open={modelNeededOpen()}
        onClose={() => {
          modelNeededOpen.set(false);
          focusComposer();
        }}
      />
      <RenameTaskSheet />
      <AccountLoginSheet window="main" />
      <MachineEnrollmentSheet />
      <ShortcutsSheet open={shortcutsOpen() && !settingsOpen()} onClose={() => shortcutsOpen.set(false)} />

      <If when={!isPhone}>
        <SettingsWindow />
      </If>
      <If when={isPhone}>
        <PhoneMenu />
      </If>
      <ChangelogWindow />
      </PopoverRoot>
    </View>
    </TooltipZoom.Provider>
  );
}

function startNewConversation() {
  selectView({ kind: "coordinator" });
  focusComposer();
}

const mainWindowOpen = signal(true);

function showMainWindow() {
  mainWindowOpen.set(true);
  Window.get("main")?.focus();
}

function syncTray() {
  const sections = tasksBySection();
  const waiting = trayWaitingCount(sections);
  const awake = keepAwakeEnabled();
  const boot = bootstrapData();
  Tray.set({
    icon: awake ? trayAwakeIcon : trayIcon,
    tooltip: [waiting > 0 ? t("menubar.waiting", { n: waiting }) : "", awake ? t("menubar.awake") : ""]
      .filter(Boolean)
      .join(" · ") || "Cairn",
    title: waiting > 0 ? [{ text: String(waiting) }] : undefined,
    onClick: (event) => toggleTrayPopover(event.bounds),
    menu: trayMenuItems(
      {
        sections,
        machines: boot?.machines ?? [],
        userName: boot?.user?.displayName ?? boot?.user?.name ?? null,
        localRunnerLabel: localRunnerManaged()
          ? t("menubar.localRunner", { state: runnerStateLabel(hostTrayState()?.runner) })
          : null,
      },
      {
        openCoordinator: () => {
          showMainWindow();
          selectView({ kind: "coordinator" });
        },
        openTask: (todo) => {
          showMainWindow();
          openTask(todo);
        },
        openSettings: () => openSettings(),
        onToggleLocalRunner: localRunnerManaged() ? () => void toggleLocalRunner() : undefined,
      },
    ),
  });
}

function App() {
  usePhoneTextSize(untracked(fontScale));
  if (isAvailable && isMac) {
    effect(() => Menu.setApplicationMenu([
      {
        label: "Cairn",
        submenu: [
          { role: "about", label: t("menubar.role.about") },
          {
            label: t("menubar.checkUpdate"),
            symbol: "arrow.down.circle",
            onSelect: () => void checkAppUpdate(true),
          },
          { type: "separator" },
          {
            label: t("menubar.settings"),
            shortcut: "mod+,",
            onSelect: () => openSettings(),
          },
          { type: "separator" },
          { role: "hide", label: t("menubar.role.hide") },
          { role: "hideOthers", label: t("menubar.role.hideOthers") },
          { role: "showAll", label: t("menubar.role.showAll") },
          { type: "separator" },
          { role: "quit", label: t("menubar.role.quit") },
        ],
      },
      {
        label: t("menubar.edit"),
        submenu: [
          { role: "undo", label: t("menubar.role.undo") },
          { role: "redo", label: t("menubar.role.redo") },
          { type: "separator" },
          { role: "cut", label: t("menubar.role.cut") },
          { role: "copy", label: t("menubar.role.copy") },
          { role: "paste", label: t("menubar.role.paste") },
          { role: "selectAll", label: t("menubar.role.selectAll") },
          { type: "separator" },
          { label: t("menubar.copyLink"), onSelect: () => copyThreadLink(activeView()) },
          { label: t("menubar.copyConversation"), onSelect: copyConversation },
          { label: t("menubar.find"), shortcut: "mod+f", onSelect: openFind },
          { label: t("menubar.findNext"), shortcut: "mod+g", onSelect: () => stepFind(1) },
          { label: t("menubar.findPrevious"), onSelect: () => stepFind(-1) },
        ],
      },
      {
        label: t("menubar.view"),
        submenu: [
          { label: t("menubar.toggleSidebar"), shortcut: "mod+\\", onSelect: () => toggleSidebar() },
          { label: t("menubar.togglePanel"), shortcut: "mod+.", onSelect: () => toggleRightPanel() },
          { label: t("menubar.statusPanel"), shortcut: "mod+shift+s", onSelect: () => toggleTrayPopover(null) },
          { label: t("menubar.search"), shortcut: "mod+k", onSelect: () => searchOpen.update((v) => (v ? false : "all")) },
          { type: "separator" },
          { label: t("menubar.unfoldProjects"), onSelect: () => foldAllProjects(false) },
          { label: t("menubar.foldProjects"), onSelect: () => foldAllProjects(true) },
          { type: "separator" },
          { label: t("menubar.zoomIn"), shortcut: "mod+plus", onSelect: () => stepZoom(1) },
          { label: t("menubar.zoomOut"), shortcut: "mod+minus", onSelect: () => stepZoom(-1) },
          { label: t("menubar.actualSize"), shortcut: "mod+0", onSelect: resetZoom },
          { type: "separator" },
          { role: "toggleFullScreen", label: t("menubar.role.toggleFullScreen") },
        ],
      },
      {
        label: t("menubar.go"),
        submenu: [
          { label: t("menubar.newConversation"), shortcut: "mod+n", onSelect: startNewConversation },
          { label: t("menubar.focusInput"), shortcut: "mod+l", onSelect: focusComposer },
          { label: t("menubar.dictate"), shortcut: "mod+shift+d", onSelect: toggleVoiceInput },
          { type: "separator" },
          { label: t("menubar.back"), shortcut: "mod+[", onSelect: goBack },
          { label: t("menubar.forward"), shortcut: "mod+]", onSelect: goForward },
          { type: "separator" },
          { label: t("menubar.previousTask"), shortcut: "mod+alt+up", onSelect: () => stepTask(-1) },
          { label: t("menubar.nextTask"), shortcut: "mod+alt+down", onSelect: () => stepTask(1) },
          { label: t("menubar.renameTask"), shortcut: "mod+alt+r", onSelect: renameCurrentTask },
        ],
      },
      {
        label: t("menubar.window"),
        submenu: [{ role: "minimize", label: t("menubar.role.minimize") }, { role: "zoom", label: t("menubar.role.zoom") },
          { label: t("menubar.closeTab"), shortcut: "mod+w", onSelect: closeTabOrWindow },
          { role: "close", label: t("menubar.closeWindow"), shortcut: "mod+shift+w" }],
      },
      {
        label: t("menubar.help"),
        submenu: [
          { label: t("menubar.docs"), onSelect: () => void openCairnDocs(traceLocale()) },
          { type: "separator" },
          { label: t("menubar.shortcuts"), shortcut: "mod+/", onSelect: () => shortcutsOpen.set(true) },
        ],
      },
    ]));
    cleanup(Application.on("reopen", showMainWindow));
  }
  cleanup(UrlScheme.on("open", ({ url }) => void handleDeepLink(url, showMainWindow)));
  keepOpenTask();
  refreshOnReturn();
  if (isAvailable) {
    cleanup(
      Application.on("quit", () => {
        stopHostEventStream();
        void detachThisComputer().catch(() => {});
      }),
    );
  }
  cleanup(disposeKeepAwake);
  void loadCloseBehavior();
  if (isAvailable) {
    effect(syncTray);
    effect(() => {
      Application.setQuitMode?.(resolveApplicationQuitMode({ behavior: closeBehavior(), trayAvailable: isAvailable }));
    });
  }
  return (
    <>
      <Window
        id="main"
        open={mainWindowOpen()}
        onOpenChange={(e) => {
          mainWindowOpen.set(e.open);
          if (
            !e.open &&
            isAvailable &&
            resolveMainWindowCloseAction({ behavior: closeBehavior(), trayAvailable: isAvailable }) === "quit"
          ) {
            Application.quit?.();
          }
        }}
        title="Cairn"
        restoreBounds
        defaultSize={{ width: 1280, height: 820 }}
        minSize={MAIN_WINDOW_MIN_SIZE}
        backdrop={WINDOW_BACKDROP}
        titleBar={desktopWindowTitleBar(platform.os)}
      >
        <Workspace />
      </Window>
      <TrayPopover onShowMain={showMainWindow} />
    </>
  );
}

await loadLanguage();
mount(App);
