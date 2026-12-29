import { RenameTaskSheet } from "./src/components/RenameTaskSheet";
import { FeedbackSheet } from "./src/components/FeedbackSheet";
import { copyThreadLink, openTask, renameCurrentTask, stepTask } from "./src/ui/task-menu";
import { cleanup, effect, fontScale, keymap, lifecycle, mount, platform, signal, untracked, UrlScheme, View, windowSize } from "nsh";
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
import { StageCoordinatorPortal } from "./src/components/StageCoordinatorPortal";
import { SearchPalette } from "./src/components/SearchPalette";
import { AccountLoginSheet } from "./src/components/AccountLoginSheet";
import { MachineEnrollmentSheet } from "./src/components/MachineEnrollmentSheet";
import { CreateProjectSheet } from "./src/components/CreateProjectSheet";
import { GithubCodeSheet } from "./src/components/AppsSection";
import { SettingsWindow } from "./src/components/SettingsWindow";
import { ChangelogWindow, UpdatedNotice } from "./src/components/UpdatedNotice";
import { ShortcutsSheet } from "./src/components/ShortcutsSheet";
import { SHORTCUTS } from "./src/lib/shortcuts";
import { hasNativeControls, NativeDockBadge } from "./src/ui/native-controls";
import { COLLAPSED_ACTIONS_RIGHT, Sidebar, TopActionsCapsule } from "./src/components/Sidebar";
import { TrayPopover } from "./src/components/TrayPopover";
import { openCairnDocs } from "./src/lib/docs-links";
import { disposeKeepAwake, keepAwakeEnabled } from "./src/lib/keep-awake";
import { rightSlide, sidebarSlide } from "./src/ui/panel-slide";
import { SlidingPanel } from "./src/ui/sliding-panel";
import { TooltipZoom } from "./src/ui/native-tooltip";
import { effectiveZoomedSize, MAIN_WINDOW_MIN_SIZE, mainWindowPanelBounds, rightPanelTargetGeometry, zoomSurfaceStyle } from "./src/lib/window-layout";
import { dragCollapseFloor, evaluatePanelDragCollapse, panelResizing, settlePanelDragWidth } from "./src/lib/panel-drag-collapse";
import { handleWindowKeyDown, pasteToActiveShortcutTarget } from "./src/lib/window-shortcuts";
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
  runnersPopoverOpen,
  shortcutsOpen,
  toggleRightExpanded,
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
  appUpdatePhase,
  relaunchIntoUpdate,
  toggleSidebar,
  toggleTrayPopover,
  widgetHeights,
  keepOpenTask,
  pickAndUploadFiles,
  stagePortalActive,
  openStagePortalCompose,
  toggleStagePortalPeek,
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
  const sidebarDragSize = signal<number | null>(null);
  const rightDragSize = signal<number | null>(null);
  const sidebarDragVisual = signal({ shift: 0, opacity: 1 });
  const rightDragVisual = signal({ shift: 0, opacity: 1 });
  const draggingHandles = new Set<number>();
  const syncHandleState = (index: number, state: "idle" | "hovered" | "pressed" | "dragging") => {
    if (state === "dragging") draggingHandles.add(index);
    else draggingHandles.delete(index);
    const active = draggingHandles.size > 0;
    if (panelResizing() !== active) {
      panelResizing.set(active);
      if (!active) {
        const bounds = panelBounds();
        if (sidebarDragSize() !== null) {
          sidebarWidth.set(settlePanelDragWidth(sidebarDragSize()!, bounds.sidebarMin, bounds.sidebarMax, sidebarWidth()));
          sidebarDragSize.set(null);
        }
        if (rightDragSize() !== null) {
          rightWidth.set(settlePanelDragWidth(rightDragSize()!, bounds.rightMin, bounds.rightMax, rightWidth()));
          rightDragSize.set(null);
        }
        if (sidebarDragVisual().shift !== 0 || sidebarDragVisual().opacity !== 1) sidebarDragVisual.set({ shift: 0, opacity: 1 });
        if (rightDragVisual().shift !== 0 || rightDragVisual().opacity !== 1) rightDragVisual.set({ shift: 0, opacity: 1 });
      }
    }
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
  effect(() => {
    if (needsPairing() || onboardingOpen() || searchOpen()) return;
    const next = () => switchRightTab(1);
    const previous = () => switchRightTab(-1);
    const bindings: Record<string, () => void> = {
      [SHORTCUTS.findInChat.binding]: openFind,
      [SHORTCUTS.newRightTab.binding]: openNewTab,
      [SHORTCUTS.reopenRightTab.binding]: restoreRightTab,
      [SHORTCUTS.searchTabs.binding]: () => searchOpen.set("tabs"),
      [SHORTCUTS.tabTerminal.binding]: () => setRightTab("terminal"),
    };
    if (rightOpen()) {
      bindings[SHORTCUTS.closeTab.binding] = closeTabOrWindow;
      bindings[SHORTCUTS.toggleRightExpand.binding] = () => toggleRightExpanded();
      for (const key of ["mod+alt+right", "ctrl+tab", "mod+shift+]", "ctrl+pagedown"]) bindings[key] = next;
      for (const key of ["mod+alt+left", "ctrl+shift+tab", "mod+shift+[", "ctrl+pageup"]) bindings[key] = previous;
      for (let n = 1; n <= 9; n++) bindings[`mod+${n}`] = () => selectRightTabNumber(n);
    }
    cleanup(keymap.bind(bindings, { when: "always", overFocused: true }));
  });

  const unbindKeys = keymap.bind({
    [SHORTCUTS.openSettings.binding]: () => openSettings(),
    [SHORTCUTS.shortcutsHelp.binding]: () => shortcutsOpen.update((v) => !v),
    [SHORTCUTS.zoomIn.binding]: () => stepZoom(1),
    "mod+shift+plus": () => stepZoom(1),
    [SHORTCUTS.zoomOut.binding]: () => stepZoom(-1),
    [SHORTCUTS.zoomReset.binding]: resetZoom,
    [SHORTCUTS.newChat.binding]: startNewConversation,
    [SHORTCUTS.focusComposer.binding]: focusActiveComposer,
    [SHORTCUTS.peekStageChat.binding]: () => {
      if (stagePortalActive()) toggleStagePortalPeek();
    },
    [SHORTCUTS.renameTask.binding]: renameCurrentTask,
    [SHORTCUTS.prevTask.binding]: () => stepTask(-1),
    [SHORTCUTS.nextTask.binding]: () => stepTask(1),
    [SHORTCUTS.goBack.binding]: goBack,
    [SHORTCUTS.goForward.binding]: goForward,
    [SHORTCUTS.globalSearch.binding]: () => searchOpen.update((v) => (v ? false : "all")),
    [SHORTCUTS.copyReply.binding]: copyLatestReply,
    [SHORTCUTS.attachFiles.binding]: () => void pickAndUploadFiles(),
    [SHORTCUTS.voiceInput.binding]: toggleVoiceInput,
    [SHORTCUTS.switchModel.binding]: () => modelPickerOpen.update((v) => !v),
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
  cleanup(keymap.bind({ escape: () => searchOpen() && searchOpen.set(false) }));
  cleanup(keymap.bind({ "mod+v": () => void pasteToActiveShortcutTarget() }, { when: "notEditing" }));
  cleanup(keymap.bind({ [SHORTCUTS.restartUpdate.binding]: () => { if (appUpdatePhase() === "ready") void relaunchIntoUpdate(); } }, { when: "notEditing" }));

  const panelBounds = () => mainWindowPanelBounds(rootSize().width, { sidebarVisible: sidebarSlide.mounted(), rightVisible: rightSlide.mounted() });
  const rightGeometry = () => rightPanelTargetGeometry({
    containerWidth: rootSize().width,
    sidebarOpen: sidebarSlide.mounted(),
    sidebarWidth: sidebarLaidWidth(),
    rightWidth: rightWidth(),
    rightExpanded: rightExpanded(),
    dividerPx: DIVIDER_PX,
    collapsedActionsReserve: COLLAPSED_ACTIONS_RIGHT + 64,
    laidOutRailWidth: railWidth(),
  });

  return (
    <TooltipZoom.Provider value={appZoom}>
    <If when={hasNativeControls}>
      <NativeDockBadge label={trayWaitingCount(tasksBySection()) > 0 ? String(trayWaitingCount(tasksBySection())) : ""} style={{ position: "absolute", width: 0, height: 0 }} />
    </If>
    <View
      testID="workspace-root"
      class="flex-1"
      focusable
      onKeyDown={handleWindowKeyDown}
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
            handleClass="w-[2px] bg-transparent"
            handleAccessibilityLabel="调整面板宽度"
            renderHandle={(ctx) => {
              syncHandleState(ctx.index, ctx.state);
              return <View class="w-[2px] flex-1 bg-transparent" />;
            }}
            class="flex-1"
          >
            <ResizablePanel
              visible={sidebarSlide.mounted()}
              size={sidebarDragSize() ?? sidebarWidth()}
              minSize={dragCollapseFloor(panelBounds().sidebarMin)}
              maxSize={panelBounds().sidebarMax}
              onResize={(e) => {
                const bounds = panelBounds();
                const outcome = evaluatePanelDragCollapse({
                  size: e.size,
                  minSize: bounds.sidebarMin,
                  maxSize: bounds.sidebarMax,
                  lastValidWidth: sidebarWidth(),
                  side: "left",
                });
                if (outcome.collapsed) {
                  sidebarDragSize.set(e.size);
                  sidebarDragVisual.set({ shift: 0, opacity: 1 });
                  sidebarWidth.set(outcome.restoreWidth);
                  if (sidebarOpen()) sidebarOpen.set(false);
                  queueMicrotask(() => sidebarDragSize.set(null));
                  return;
                }
                if (e.size < bounds.sidebarMin) {
                  sidebarDragSize.set(outcome.panelSize);
                  sidebarDragVisual.set({ shift: outcome.dampedShift, opacity: outcome.opacity });
                  return;
                }
                if (sidebarDragSize() !== null) sidebarDragSize.set(null);
                if (sidebarDragVisual().shift !== 0 || sidebarDragVisual().opacity !== 1) sidebarDragVisual.set({ shift: 0, opacity: 1 });
                sidebarWidth.set(outcome.restoreWidth);
              }}
              style={{ zIndex: sidebarSlide.moving() ? 1 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                style={
                  sidebarDragVisual().shift !== 0 || sidebarDragVisual().opacity !== 1
                    ? { opacity: sidebarDragVisual().opacity, transform: [{ translateX: sidebarDragVisual().shift }] }
                    : undefined
                }
                onLayout={(e) => {
                  const next = e.bounds.size.width;
                  if (next > 0 && sidebarDragSize() === null && Math.abs(next - sidebarLaidWidth()) >= 1) {
                    sidebarLaidWidth.set(next);
                  }
                }}
              >
                <SlidingPanel slide={sidebarSlide} side="left" width={sidebarLaidWidth()}>
                  <Sidebar />
                </SlidingPanel>
              </View>
            </ResizablePanel>

            <ResizablePanel visible={!rightExpanded() || rightSlide.leaving()} minSize={rightSlide.leaving() ? 0 : panelBounds().centerMin} style={{ overflow: "visible" }}>
              <View
                class="flex-1"
                style={{
                  marginLeft: sidebarSlide.leaving() ? -(sidebarLaidWidth() + DIVIDER_PX) : 0,
                  marginRight: rightSlide.leaving() ? -(rightGeometry().panelWidth + DIVIDER_PX) : 0,
                }}
              >
                <ConversationPane />
              </View>
            </ResizablePanel>

            <ResizablePanel
              visible={rightSlide.mounted()}
              size={rightSlide.leaving() ? rightGeometry().panelWidth : rightExpanded() ? undefined : (rightDragSize() ?? rightWidth())}
              minSize={dragCollapseFloor(panelBounds().rightMin)}
              maxSize={rightExpanded() ? undefined : panelBounds().rightMax}
              onResize={(e) => {
                if (rightExpanded()) return;
                const bounds = panelBounds();
                const outcome = evaluatePanelDragCollapse({
                  size: e.size,
                  minSize: bounds.rightMin,
                  maxSize: bounds.rightMax,
                  lastValidWidth: rightWidth(),
                  side: "right",
                });
                if (outcome.collapsed) {
                  rightDragSize.set(e.size);
                  rightDragVisual.set({ shift: 0, opacity: 1 });
                  rightWidth.set(outcome.restoreWidth);
                  if (rightOpen()) rightOpen.set(false);
                  queueMicrotask(() => rightDragSize.set(null));
                  return;
                }
                if (e.size < bounds.rightMin) {
                  rightDragSize.set(outcome.panelSize);
                  rightDragVisual.set({ shift: outcome.dampedShift, opacity: outcome.opacity });
                  return;
                }
                if (rightDragSize() !== null) rightDragSize.set(null);
                if (rightDragVisual().shift !== 0 || rightDragVisual().opacity !== 1) rightDragVisual.set({ shift: 0, opacity: 1 });
                rightWidth.set(outcome.restoreWidth);
              }}
              style={{ zIndex: rightSlide.moving() ? 1 : 0, overflow: "visible" }}
            >
              <View
                class="flex-1"
                style={
                  rightDragVisual().shift !== 0 || rightDragVisual().opacity !== 1
                    ? { opacity: rightDragVisual().opacity, transform: [{ translateX: rightDragVisual().shift }] }
                    : undefined
                }
                onLayout={(e) => {
                  const next = e.bounds.size.width;
                  if (next > 0 && rightDragSize() === null && Math.abs(next - railWidth()) >= 1) {
                    railWidth.set(next);
                  }
                }}
              >
                <SlidingPanel slide={rightSlide} side="right" width={rightGeometry().panelWidth}>
                  <RightPanel />
                </SlidingPanel>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
        <TopActionsCapsule />
        <RightToolbar width={rightGeometry().toolbarWidth} slideWidth={rightGeometry().panelWidth} />
      </If>

      <MediaViewer width={rootSize().width} height={rootSize().height} />

      <StageCoordinatorPortal />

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
        title="先接入一个模型，再发送这条消息"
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

function focusActiveComposer() {
  if (stagePortalActive()) openStagePortalCompose();
  else focusComposer();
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
    tooltip: [waiting > 0 ? `${waiting} 项等你处理` : "", awake ? "防休眠已开启" : ""]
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
          ? `本机执行机：${runnerStateLabel(hostTrayState()?.runner)}`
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
    Menu.setApplicationMenu([
      {
        label: "Cairn",
        submenu: [
          { role: "about" },
          {
            label: "检查更新…",
            symbol: "arrow.down.circle",
            onSelect: () => void checkAppUpdate(true),
          },
          { type: "separator" },
          {
            label: "设置…",
            shortcut: "mod+,",
            onSelect: () => openSettings(),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "编辑",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          { label: "复制链接", onSelect: () => copyThreadLink(activeView()) },
          { label: "复制整段对话", onSelect: copyConversation },
          { label: "在对话中查找…", shortcut: "mod+f", onSelect: openFind },
          { label: "查找下一个", shortcut: "mod+g", onSelect: () => stepFind(1) },
          { label: "查找上一个", onSelect: () => stepFind(-1) },
        ],
      },
      {
        label: "视图",
        submenu: [
          { label: "切换侧边栏", shortcut: "mod+\\", onSelect: () => toggleSidebar() },
          { label: "切换右侧面板", shortcut: "mod+.", onSelect: () => toggleRightPanel() },
          { label: "状态面板", shortcut: "mod+shift+s", onSelect: () => toggleTrayPopover(null) },
          { label: "搜索…", shortcut: "mod+k", onSelect: () => searchOpen.update((v) => (v ? false : "all")) },
          { type: "separator" },
          { label: "展开全部项目", onSelect: () => foldAllProjects(false) },
          { label: "折叠全部项目", onSelect: () => foldAllProjects(true) },
          { type: "separator" },
          { label: "放大", shortcut: "mod+plus", onSelect: () => stepZoom(1) },
          { label: "缩小", shortcut: "mod+minus", onSelect: () => stepZoom(-1) },
          { label: "实际大小", shortcut: "mod+0", onSelect: resetZoom },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
      {
        label: "前往",
        submenu: [
          { label: "新对话", shortcut: "mod+n", onSelect: startNewConversation },
          { label: "聚焦输入框", shortcut: "mod+l", onSelect: focusActiveComposer },
          { label: "语音输入", shortcut: "mod+shift+d", onSelect: toggleVoiceInput },
          { type: "separator" },
          { label: "后退", shortcut: "mod+[", onSelect: goBack },
          { label: "前进", shortcut: "mod+]", onSelect: goForward },
          { type: "separator" },
          { label: "上一个任务", shortcut: "mod+alt+up", onSelect: () => stepTask(-1) },
          { label: "下一个任务", shortcut: "mod+alt+down", onSelect: () => stepTask(1) },
          { label: "重命名任务…", shortcut: "mod+alt+r", onSelect: renameCurrentTask },
        ],
      },
      {
        label: "窗口",
        submenu: [{ role: "minimize" }, { role: "zoom" },
          { label: "关闭标签页或窗口", shortcut: "mod+w", onSelect: closeTabOrWindow },
          { role: "close", label: "关闭窗口", shortcut: "mod+shift+w" }],
      },
      {
        label: "帮助",
        submenu: [
          { label: "使用文档", onSelect: () => void openCairnDocs(traceLocale()) },
          { type: "separator" },
          { label: "键盘快捷键", shortcut: "mod+/", onSelect: () => shortcutsOpen.set(true) },
        ],
      },
    ]);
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

mount(App);
