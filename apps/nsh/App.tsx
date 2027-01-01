import { followLanguage, loadLanguage } from "./src/store/app-store/language";
import { t } from "./src/i18n";
import { RenameTaskSheet } from "./src/features/tasks/RenameTaskSheet";
import { FeedbackSheet } from "./src/features/shell/FeedbackSheet";
import { setMainWindowVisible } from "./src/ui/app-focus";
import { copyThreadLink, openTask, renameCurrentTask, stepTask } from "./src/ui/task-menu";
import { cleanup, effect, fontScale, keymap, lifecycle, linkedSignal, mount, platform, signal, untracked, UrlScheme, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Application, currentWindow, focusedWindow, isAvailable, Menu, Tray, Window } from "nsh/desktop";
import trayIcon from "./assets/tray.svg";
import trayAwakeIcon from "./assets/tray-awake.svg";
import { openFind, stepFind } from "./src/features/conversation/ConversationFind";
import { ConversationPane, copyConversation, copyLatestReply, focusComposer, toggleVoiceInput } from "./src/features/conversation/ConversationPane";
import { toggleActiveModelPicker } from "./src/features/conversation/ConversationComposer";
import { StageCoordinatorPortal } from "./src/features/shell/StageCoordinatorPortal";
import { requestStagePortalToggleTail } from "./src/lib/stage-portal";
import { OnboardingFlow } from "./src/features/shell/OnboardingFlow";
import { AddProviderSheet } from "./src/features/settings/ProviderChoices";
import { detachThisComputer } from "./src/api/this-computer";
import { PairingView } from "./src/features/shell/PairingView";
import { MediaViewer } from "./src/features/conversation/MessageAttachments";
import { RightPanel, RightToolbar } from "./src/features/shell/RightPanel";
import { SearchPalette } from "./src/features/shell/SearchPalette";
import { AccountLoginSheet } from "./src/features/settings/AccountLoginSheet";
import { MachineEnrollmentSheet } from "./src/features/settings/MachineEnrollmentSheet";
import { CreateProjectSheet } from "./src/features/projects/CreateProjectSheet";
import { GithubCodeSheet } from "./src/features/settings/AppsSection";
import { SettingsWindow } from "./src/features/settings/SettingsWindow";
import { ChangelogWindow, UpdatedNotice } from "./src/features/shell/UpdatedNotice";
import { ShortcutsSheet } from "./src/features/shell/ShortcutsSheet";
import { SHORTCUTS } from "./src/lib/shortcuts";
import { hasNativeControls, NativeDockBadge } from "./src/ui/native-controls";
import { COLLAPSED_ACTIONS_RIGHT, Sidebar, TopActionsCapsule } from "./src/features/shell/Sidebar";
import { TrayPopover } from "./src/features/shell/TrayPopover";
import { openCairnDocs } from "./src/lib/docs-links";
import { disposeKeepAwake, keepAwakeEnabled } from "./src/lib/keep-awake";
import { rightExpandSlide, rightSlide, sidebarSlide } from "./src/ui/panel-slide";
import { SlidingPanel } from "./src/ui/sliding-panel";
import { TooltipZoom } from "./src/ui/native-tooltip";
import { effectiveZoomedSize, MAIN_WINDOW_MIN_SIZE, mainWindowPanelBounds, zoomSurfaceStyle } from "./src/lib/window-layout";
import { panelHandleDragging } from "./src/lib/panel-resize";
import { resetModifierKeys, syncModifierKey } from "./src/lib/modifier-keys";
import { handleWindowKeyDown, pasteToActiveShortcutTarget, registerWindowModShortcutFallbacks } from "./src/lib/window-shortcuts";
import { WINDOW_BACKDROP } from "./src/ui/surface-tokens";
import { desktopWindowTitleBar } from "./src/ui/window-title-bar";
import { AccountSwitchNotice } from "./src/features/shell/AccountSwitchNotice";
import { BackendUpdateNotice } from "./src/features/shell/BackendUpdateNotice";
import { ConnectionNotice } from "./src/features/shell/ConnectionNotice";
import { PopoverRoot } from "./src/ui/anchored-popover";
import { NoticeCorner, ToastBanner } from "./src/features/shell/ToastBanner";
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
  checkPendingGithubPermissionsNow,
  loadSettingsSection,
  refreshBootstrapQuiet,
  refreshNotificationPermission,
  settingsOpen,
  settingsSection,
  runnersPopoverOpen,
  shortcutsOpen,
  toggleRightExpanded,
  traceLocale,
  resetZoom,
  stepZoom,
  mediaViewer,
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
  appUpdatePhase,
  relaunchIntoUpdate,
  toggleSidebar,
  toggleTrayPopover,
  widgetHeights,
  keepOpenTask,
  pickAndUploadFiles,
} from "./src/store/app-store";
import { flushClientErrorReportSpool, startClientErrorAutoReport } from "./src/lib/client-error-report";

import { PhoneMenu } from "./src/features/shell/PhoneMenu.mobile";
import { PhoneShell } from "./src/features/shell/PhoneShell.mobile";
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
      checkPendingGithubPermissionsNow();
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
  rightExpandSlide.follow();
  void turnOffAutomaticWindowAnimation();
  void loadSystemIcons();
  void connectAndBootstrap();
  effect(() => {
    if (lifecycle() === "active") untracked(() => void reconnect());
    else resetModifierKeys();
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
  cleanup(startClientErrorAutoReport());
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
    if (connectionState() === "connected") {
      untracked(() => void flushClientErrorReportSpool());
    }
  });
  effect(() => {
    setMainWindowVisible(mainWindowOpen());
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

  const railWidth = linkedSignal(() => rightWidth());
  const draggingHandles = new Set<number>();
  const syncHandleState = (index: number, state: "idle" | "hovered" | "pressed" | "dragging") => {
    if (state === "dragging") draggingHandles.add(index);
    else draggingHandles.delete(index);
    const active = draggingHandles.size > 0;
    if (panelHandleDragging() !== active) panelHandleDragging.set(active);
  };
  const inWorkspace = () => !needsPairing() && !onboardingOpen() && !gettingReady();
  const noticePlace = () => {
    if (!inWorkspace()) return {};
    if (rightExpanded()) return { below: true };
    const right = rightOpen() ? railWidth() + DIVIDER_PX + NOTICE_GAP : CLOSED_PANEL_ACTIONS + currentWindow().titleBar().right;
    const side = sidebarOpen() ? sidebarWidth() : COLLAPSED_ACTIONS_RIGHT;
    return { right, room: Math.max(NOTICE_LEAST, rootSize().width - side - right - TITLE_ROOM) };
  };
  const measuredRootSize = signal<{ width: number; height: number } | null>(null);
  const rootSize = () => {
    const measured = measuredRootSize();
    if (measured && measured.width > 0) return measured;
    const seeded = effectiveZoomedSize(windowSize(), appZoom());
    return seeded.width > 0 ? seeded : { width: 1280, height: 820 };
  };
  const canRunTabShortcuts = () => !needsPairing() && !onboardingOpen() && !searchOpen();
  const nextRightTab = () => {
    if (canRunTabShortcuts() && rightOpen()) switchRightTab(1);
  };
  const prevRightTab = () => {
    if (canRunTabShortcuts() && rightOpen()) switchRightTab(-1);
  };
  const toggleRightExpandGuarded = () => {
    if (canRunTabShortcuts() && rightOpen()) toggleRightExpanded();
  };
  const numberTabBindings: Record<string, () => void> = {};
  for (let n = 1; n <= 9; n++) {
    const num = n;
    numberTabBindings[`mod+${num}`] = () => {
      if (canRunTabShortcuts() && rightOpen()) selectRightTabNumber(num);
    };
  }

  const unbindKeys = keymap.bind({
    [SHORTCUTS.findInChat.binding]: () => {
      if (canRunTabShortcuts()) openFind();
    },
    [SHORTCUTS.newRightTab.binding]: () => {
      if (canRunTabShortcuts()) openNewTab();
    },
    [SHORTCUTS.reopenRightTab.binding]: () => {
      if (canRunTabShortcuts()) restoreRightTab();
    },
    [SHORTCUTS.searchTabs.binding]: () => {
      if (canRunTabShortcuts()) searchOpen.set("tabs");
    },
    [SHORTCUTS.tabTerminal.binding]: () => {
      if (canRunTabShortcuts()) setRightTab("terminal");
    },
    [SHORTCUTS.closeTab.binding]: closeTabOrWindow,
    [SHORTCUTS.toggleRightExpand.binding]: toggleRightExpandGuarded,
    "mod+alt+right": nextRightTab,
    "ctrl+tab": nextRightTab,
    "mod+shift+]": nextRightTab,
    "ctrl+pagedown": nextRightTab,
    "mod+alt+left": prevRightTab,
    "ctrl+shift+tab": prevRightTab,
    "mod+shift+[": prevRightTab,
    "ctrl+pageup": prevRightTab,
    ...numberTabBindings,
    [SHORTCUTS.openSettings.binding]: () => openSettings(),
    [SHORTCUTS.shortcutsHelp.binding]: () => shortcutsOpen.update((v) => !v),
    [SHORTCUTS.zoomIn.binding]: () => stepZoom(1),
    "mod+shift+plus": () => stepZoom(1),
    [SHORTCUTS.zoomOut.binding]: () => stepZoom(-1),
    [SHORTCUTS.zoomReset.binding]: resetZoom,
    [SHORTCUTS.newChat.binding]: startNewConversation,
    [SHORTCUTS.focusComposer.binding]: focusComposer,
    [SHORTCUTS.renameTask.binding]: renameCurrentTask,
    [SHORTCUTS.prevTask.binding]: () => stepTask(-1),
    [SHORTCUTS.nextTask.binding]: () => stepTask(1),
    [SHORTCUTS.goBack.binding]: goBack,
    [SHORTCUTS.goForward.binding]: goForward,
    [SHORTCUTS.globalSearch.binding]: () => searchOpen.update((v) => (v ? false : "all")),
    [SHORTCUTS.copyReply.binding]: copyLatestReply,
    [SHORTCUTS.attachFiles.binding]: () => void pickAndUploadFiles(),
    [SHORTCUTS.voiceInput.binding]: toggleVoiceInput,
    [SHORTCUTS.switchModel.binding]: toggleActiveModelPicker,
    [SHORTCUTS.toggleStageTail.binding]: requestStagePortalToggleTail,
    [SHORTCUTS.trayPanel.binding]: () => toggleTrayPopover(null),
    [SHORTCUTS.toggleSidebar.binding]: () => toggleSidebar(),
    [SHORTCUTS.toggleRightPanel.binding]: () => toggleRightPanel(),
    [SHORTCUTS.openRunners.binding]: () => runnersPopoverOpen.update((v) => !v),
    [SHORTCUTS.openWorktrees.binding]: () => openSettings("git"),
    [SHORTCUTS.tabTasks.binding]: () => setRightTab("tasks"),
    [SHORTCUTS.tabOutputs.binding]: () => setRightTab("outputs"),
    "alt+shift+mod+b": () => setRightTab("browser"),
    [SHORTCUTS.tabComputers.binding]: () => setRightTab("computers"),
    [SHORTCUTS.tabMemory.binding]: () => setRightTab("memory"),
  }, { when: "always", overFocused: true });
  cleanup(unbindKeys);
  cleanup(registerWindowModShortcutFallbacks({
    [SHORTCUTS.openSettings.binding]: () => openSettings(),
    [SHORTCUTS.shortcutsHelp.binding]: () => shortcutsOpen.update((v) => !v),
    [SHORTCUTS.goBack.binding]: goBack,
    [SHORTCUTS.goForward.binding]: goForward,
    [SHORTCUTS.toggleSidebar.binding]: () => toggleSidebar(),
    [SHORTCUTS.toggleRightPanel.binding]: () => toggleRightPanel(),
    [SHORTCUTS.toggleRightExpand.binding]: toggleRightExpandGuarded,
    "mod+shift+[": prevRightTab,
    "mod+shift+]": nextRightTab,
  }));
  effect(() => {
    if (!searchOpen()) return;
    cleanup(keymap.bind({ escape: () => searchOpen.set(false) }));
  });
  cleanup(keymap.bind({ "mod+v": () => void pasteToActiveShortcutTarget() }, { when: "notEditing" }));
  cleanup(keymap.bind({ [SHORTCUTS.restartUpdate.binding]: () => { if (appUpdatePhase() === "ready") void relaunchIntoUpdate(); } }, { when: "notEditing" }));

  const panelBounds = () => mainWindowPanelBounds(rootSize().width, { sidebarVisible: sidebarSlide.mounted(), rightVisible: rightSlide.mounted() });
  const rightExpandActive = () => rightExpandSlide.mounted() && rightOpen() && !rightSlide.leaving();
  const expandMoving = () => rightExpandSlide.moving() && rightOpen() && !rightSlide.leaving();
  const sidebarTaken = () => (sidebarSlide.mounted() && !sidebarSlide.leaving() ? sidebarLaidWidth() + DIVIDER_PX : 0);
  const expandedRightWidth = () => Math.max(panelBounds().rightMin, rootSize().width - sidebarTaken());
  const normalRightWidth = () => {
    const b = panelBounds();
    return Math.max(b.rightMin, Math.min(b.rightMax, railWidth()));
  };
  const expandDelta = () => Math.max(0, expandedRightWidth() - normalRightWidth());
  const centerHidden = () => rightExpandActive() && !expandMoving();

  return (
    <TooltipZoom.Provider value={appZoom}>
    <If when={hasNativeControls}>
      <NativeDockBadge label={trayWaitingCount(tasksBySection()) > 0 ? String(trayWaitingCount(tasksBySection())) : ""} style={{ position: "absolute", width: 0, height: 0 }} />
    </If>
    <View
      testID="workspace-root"
      class="flex-1"
      focusable
      onKeyDown={(e) => {
        syncModifierKey(e, true);
        handleWindowKeyDown(e);
      }}
      onKeyUp={(e) => syncModifierKey(e, false)}
      onLayout={(e) => measuredRootSize.set(e.bounds.size)}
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
            handleClass="w-[2px]"
            handleAccessibilityLabel={t("menubar.resizePanels")}
            renderHandle={(ctx) => {
              syncHandleState(ctx.index, ctx.state);
              const slide = () => (ctx.index === 0 && sidebarSlide.mounted() ? sidebarSlide : rightSlide);
              return (
                <If when={!slide().leaving()}>
                  <View testID={`panel-seam-${ctx.index}`} class="w-[2px] bg-background" style={{ height: rootSize().height }} />
                </If>
              );
            }}

            class="flex-1"
          >
            <ResizablePanel
              visible={sidebarSlide.mounted()}
              size={sidebarWidth()}
              minSize={panelBounds().sidebarMin}
              maxSize={panelBounds().sidebarMax}
              onResize={(e) => {
                const bounds = panelBounds();
                sidebarWidth.set(Math.max(bounds.sidebarMin, Math.min(bounds.sidebarMax, e.size)));
              }}
              style={{ zIndex: sidebarSlide.moving() ? 2 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                onLayout={(e) => {
                  const next = e.bounds.size.width;
                  if (next > 0 && Math.abs(next - sidebarLaidWidth()) >= 1) {
                    sidebarLaidWidth.set(next);
                  }
                }}
              >
                <SlidingPanel slide={sidebarSlide} side="left" width={sidebarLaidWidth()}>
                  <Sidebar />
                </SlidingPanel>
              </View>
            </ResizablePanel>

            <ResizablePanel visible={true} minSize={rightSlide.leaving() ? 0 : panelBounds().centerMin} style={{ overflow: "visible" }}>
              <View
                class="flex-1"
                style={{
                  marginLeft: sidebarSlide.leaving() ? -(sidebarLaidWidth() + DIVIDER_PX) : 0,
                  marginRight: rightSlide.leaving() ? -(railWidth() + DIVIDER_PX) : 0,
                  visibility: centerHidden() ? "hidden" : "visible",
                  pointerEvents: centerHidden() ? "none" : "auto",
                }}
              >
                <ConversationPane />
              </View>
            </ResizablePanel>

            <ResizablePanel
              visible={rightSlide.mounted()}
              size={rightSlide.leaving() ? railWidth() : rightWidth()}
              minSize={panelBounds().rightMin}
              maxSize={panelBounds().rightMax}
              onResize={(e) => {
                if (rightExpanded() || rightExpandSlide.mounted()) return;
                const bounds = panelBounds();
                rightWidth.set(Math.max(bounds.rightMin, Math.min(bounds.rightMax, e.size)));
              }}
              style={{ zIndex: rightSlide.moving() || rightExpandActive() ? 1 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                style={{ overflow: "visible" }}
                onLayout={(e) => {
                  const next = e.bounds.size.width;
                  if (next > 0 && Math.abs(next - untracked(railWidth)) >= 1) {
                    railWidth.set(next);
                  }
                }}
              >
                <View
                  class="flex-1"
                  style={{
                    marginLeft: rightExpandActive() ? -expandDelta() : 0,
                    overflow: "visible",
                  }}
                >
                  <SlidingPanel
                    slide={rightSlide}
                    side="right"
                    width={railWidth()}
                    expand={rightExpandSlide}
                    expandDelta={rightOpen() && !rightSlide.leaving() ? expandDelta() : 0}
                  >
                    <RightPanel collapsedLeftReserve={COLLAPSED_ACTIONS_RIGHT + 10} />
                  </SlidingPanel>
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
        <TopActionsCapsule />
        <If when={!mediaViewer()}>
          <RightToolbar />
        </If>
      </If>

      <MediaViewer width={rootSize().width} height={rootSize().height} />
      <If when={!isPhone && inWorkspace()}>
        <StageCoordinatorPortal />
      </If>

      <SearchPalette onNewConversation={startNewConversation} />

      <NoticeCorner {...noticePlace()}>
        <If when={inWorkspace()}>
          <ConnectionNotice />
          <BackendUpdateNotice />
          <AccountSwitchNotice />
          <UpdatedNotice />
        </If>
        <If when={isPhone || !settingsOpen()}>
          <ToastBanner />
        </If>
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
      <FeedbackSheet />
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
          {
            label: t("menubar.toggleExpandPanel"),
            shortcut: "mod+shift+.",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen() && rightOpen()) toggleRightExpanded();
            },
          },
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
        submenu: [
          { role: "minimize", label: t("menubar.role.minimize") },
          { role: "zoom", label: t("menubar.role.zoom") },
          { type: "separator" },
          {
            label: t("menubar.newTab"),
            shortcut: "mod+t",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen()) openNewTab();
            },
          },
          {
            label: t("menubar.reopenTab"),
            shortcut: "mod+shift+t",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen()) restoreRightTab();
            },
          },
          {
            label: t("menubar.previousTab"),
            shortcut: "mod+shift+[",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen() && rightOpen()) switchRightTab(-1);
            },
          },
          {
            label: t("menubar.nextTab"),
            shortcut: "mod+shift+]",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen() && rightOpen()) switchRightTab(1);
            },
          },
          {
            label: t("menubar.previousTabAlt"),
            shortcut: "mod+alt+left",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen() && rightOpen()) switchRightTab(-1);
            },
          },
          {
            label: t("menubar.nextTabAlt"),
            shortcut: "mod+alt+right",
            onSelect: () => {
              if (!needsPairing() && !onboardingOpen() && !searchOpen() && rightOpen()) switchRightTab(1);
            },
          },
          { type: "separator" },
          { label: t("menubar.closeTab"), shortcut: "mod+w", onSelect: closeTabOrWindow },
          { role: "close", label: t("menubar.closeWindow"), shortcut: "mod+shift+w" },
        ],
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
