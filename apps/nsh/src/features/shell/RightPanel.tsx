import { isKeepAliveTabKind, reconcileKeepAliveTabIds } from "../../lib/right-tab-keepalive";
import { currentPlatformOs } from "../../lib/platform/index";
import { outputsGridColumns } from "../../lib/window-layout";
import { MenuButton } from "../../ui/menu-button";
import { BrowserTab } from "../preview/BrowserTab";
import { MemoryPanel } from "../settings/Memories";
import { homedir } from "os";
import process, { spawn, type ChildProcess } from "process";
import { cleanup, colorScheme, computed, effect, type LayoutAnimationAnimation, lifecycle, reduceMotion, signal, Text, untracked, View, type ViewRef } from "nsh";
import { createTerminalDa1Fallback, resolveLocalShellLaunch, TERMINAL_SCROLLBACK, terminalFontFamily, terminalPalette } from "../../lib/terminal-config";
import { Button, Terminal, type TerminalRef } from "nsh/base";
import { type MenuItem } from "nsh/desktop";
import iphoneUseIcon from "../../../assets/iphone-use.png";
import mobileMcpIcon from "../../../assets/mobile-mcp.svg";
import { connectMachinePty, openMachinePtyToken } from "../../api/cairn-client";
import type { RightPanelTab, RightPanelTabKind, RightTabId } from "../../api/types";
import { THUMBNAIL_LIMIT } from "../../lib/message-attachments";
import { OUTPUT_TYPE_NAMES, type OutputType } from "../../lib/outputs";
import {
  isHeadlessDesktop,
  isSelfMachine,
  machineOsSummary,
  machineSurfaces,
  orderMachines,
} from "../../lib/machine-surfaces";
import {
  deviceEntryIconName,
  findConnectedPreset,
  isMobileOrSimulatorMachine,
  localMcpPresetsForOs,
  parseConnectedLocalMcps,
} from "../../lib/local-capabilities";
import { deviceName, machineActivity } from "../../lib/format";
import { machineOfflineCheckHint } from "../../lib/machine-offline";
import { t } from "../../i18n";
import { SHORTCUTS } from "../../lib/shortcuts";
import { DevicesEmptyOrLoading, machineCollectionState } from "./AsyncCollection";
import { isMobileDevice, mobileDeviceMetaLine, toMobileDeviceTarget } from "../../lib/mobile-device";
import { rowDetail, taskTone, withLatinSpaces } from "../../lib/task-standing";
import { toggleTaskSelection } from "../../lib/task-selection";
import { TaskSelectionBar } from "../tasks/TaskSelectionBar";
import {
  RIGHT_TAB_LABELS,
  rightTabTitle,
  annotating,
  appNoteId,
  noteTargetOf,
  readySurfaces,
  runsHere,
  taskAppOf,
  activeTodos,
  allTodos,
  activeView,
  activeTaskTodo,
  activateRightTab,
  activeRightTabId,
  activeRightTabObj,
  addRightTab,
  appZoom,
  artifactStatus,
  outputs,
  bootstrapData,
  closeRightTab,
  computers,
  computersFailed,
  computersLoading,
  hostConfig,
  browserLaunchingMachineIds,
  launchComputerScreen,
  openMachineBrowser,
  loadArtifactsForActiveView,
  loadComputers,
  mediaViewer,
  moveRightTab,
  openMobileLiveTab,
  openNativeMenu,
  openSettings,
  rightExpanded,
  rightOpen,
  rightTabs,
  rightWidth,
  selectView,
  selfMachineId,
  settingsCache,
  runTodoAction,
  setRightTab,
  sidebarOpen,
  tasksBySection,
  toggleRightExpanded,
  toggleRightPanel,
  visitedRightTabIds,
} from "../../store/app-store";
import { ComputerLive } from "../preview/ComputerLive";
import { MobileLiveTab } from "../preview/MobileLiveTab";
import { OutputCard, OutputFile, quantizeThumbnailWidth } from "../conversation/MessageAttachments";
import { activeHtmlPreviewTab, outputPreviewMenu, OutputPreviewTab, tabViewportOf, toggleTabViewport } from "../preview/OutputPreview";
import { appMenu, TaskAppCard, TaskAppTab } from "../tasks/TaskApp";
import { SideChatTab } from "../conversation/SideChatTab";
import { TaskThreadTab } from "../tasks/TaskThreadTab";
import { dimmedBehind } from "../../ui/app-focus";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { FloatingSurface } from "../../ui/floating-primitives";
import { FoldChevron } from "../../ui/fold-chevron";
import { executionEngineKey } from "../../lib/brand-identity";
import { EngineMark, hasEngineMark, Icon, MachineMark, Mark } from "../../ui/icons";
import { SkeletonRows, Spinner } from "../../ui/loading";
import { OptionRow } from "../../ui/option-row";
import { KeyCaps } from "../../ui/key-cap";
import {
  PanelToggleButton,
  BranchLineRow,
  GlassIconButton,
  GlassPillGroup,
  MacButton,
  NativePopover,
  NativePressButton,
  StatusDot,
} from "../../ui/primitives";
import { panelResizing } from "../../lib/panel-resize";
import { PANEL_SLIDE_MS, rightSlide } from "../../ui/panel-slide";
import { EmptyState } from "../../ui/search-field";
import { copyThreadLink, openTask, openTaskMenu, quotaResumeMenuItems, renamingTask } from "../../ui/task-menu";
import { FILL, OPTION_ROW, SURFACE_PRESETS, surfaceShellClass } from "../../ui/surface-tokens";
import { TopBar, TopBarScroll } from "../../ui/top-bar";
import { hostWindow } from "../../ui/host-window";

export const RIGHT_TAB_DEFS: { id: RightTabId; label: string; icon: string; keys: string[] }[] = [
  { id: "tasks", get label() { return RIGHT_TAB_LABELS.tasks; }, icon: "layers", keys: ["⌥", "⇧", "⌘", "T"] },
  { id: "outputs", get label() { return RIGHT_TAB_LABELS.outputs; }, icon: "box", keys: ["⌥", "⇧", "⌘", "O"] },
  { id: "browser", get label() { return RIGHT_TAB_LABELS.browser; }, icon: "globe", keys: ["⌥", "⇧", "⌘", "B"] },
  { id: "computers", get label() { return RIGHT_TAB_LABELS.computers; }, icon: "monitor", keys: ["⌥", "⇧", "⌘", "C"] },
  { id: "terminal", get label() { return RIGHT_TAB_LABELS.terminal; }, icon: "terminal", keys: ["⌃", "⇧", "`"] },
  { id: "memory", get label() { return RIGHT_TAB_LABELS.memory; }, icon: "sparkles", keys: ["⌥", "⇧", "⌘", "M"] },
  { id: "side-chat", get label() { return RIGHT_TAB_LABELS["side-chat"]; }, icon: "message", keys: [] },
];

function tabIconName(kind: RightPanelTabKind): string {
  switch (kind) {
    case "tasks": return "layers";
    case "outputs": return "box";
    case "browser":
    case "app":
    case "output-preview": return "globe";
    case "computers":
    case "computer-live": return "monitor";
    case "mobile-live": return "smartphone";
    case "terminal": return "terminal";
    case "memory": return "sparkles";
    case "side-chat":
    case "task-thread": return "message";
    case "new-tab": return "plus";
  }
}

function TabKindRows(props: { prefix: string; highlighted: number; onHighlight: (index: number) => void; onPick: (id: RightTabId) => void }) {
  return (
    <Each of={RIGHT_TAB_DEFS} key={(t) => t.id}>
      {(t, index) => (
        <OptionRow
          testID={`${props.prefix}-${t().id}`}
          icon={<Icon name={t().icon} size={OPTION_ROW.iconPx} tone="fg" />}
          label={t().label}
          selected={props.highlighted === index()}
          onMouseMove={() => props.onHighlight(index())}
          onPress={() => props.onPick(t().id)}
          trailing={t().keys.length > 0 ? <KeyCaps keys={t().keys} /> : undefined}
        />
      )}
    </Each>
  );
}

function NewTabPage() {
  const highlighted = signal(-1);
  return (
    <View testID="new-tab-page" class="flex-1 items-center px-6 pt-16">
      <View class="w-full max-w-[300px]" onMouseLeave={() => highlighted.set(-1)}>
        <TabKindRows prefix="new-tab-option" highlighted={highlighted()} onHighlight={(i) => highlighted.set(i)} onPick={(id) => addRightTab(id)} />
      </View>
    </View>
  );
}

function NewTabMenu() {
  const open = signal(false);
  const highlighted = signal(-1);
  return (
    <NativePopover
      testID="right-newtab-menu"
      zoom={appZoom()}
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        highlighted.set(-1);
      }}
      width={232}
      estimatedHeight={RIGHT_TAB_DEFS.length * OPTION_ROW.heightPx + 16}
      placement="bottom"
      align="end"
      offset={8}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativePressButton
          testID="right-newtab-btn"
          accessibilityLabel={t("rightPanel.newTab")}
          active={open()}
          onHover={warmAnchor}
          onPressDown={toggle}
          class="h-7 w-7 shrink-0 items-center justify-center rounded-full"
        >
          {measure}
          <Icon name="plus" size={16} tone="fg" />
        </NativePressButton>
      )}
    >
      <View class="p-2">
        <TabKindRows
          prefix="right-newtab-option"
          highlighted={highlighted()}
          onHighlight={(i) => highlighted.set(i)}
          onPick={(id) => {
            open.set(false);
            setRightTab(id);
          }}
        />
      </View>
    </NativePopover>
  );
}

export const foldedTaskSections = signal<Record<string, boolean>>({ resolved: true, archived: true });
export const selectedTaskIds = signal<Set<string>>(new Set());

function TasksTab() {
  const sections = () => tasksBySection();
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";
  const selectedTodos = computed(() => {
    const ids = selectedTaskIds();
    if (ids.size === 0) return [];
    return allTodos().filter((todo) => ids.has(todo.id));
  });

  return (
    <View class="relative flex-1 min-h-0">
    <TopBarScroll
      testID="tasks-tab"
      surface="panel"
      contentClass={`grow px-3 pt-1 gap-3 ${selectedTodos().length > 0 ? "pb-20" : "pb-6"}`}
    >
      <If when={!bootstrapData()}>
        <SkeletonRows label={t("rightPanel.loadingTasks")} />
      </If>
      <If when={bootstrapData() && sections().length === 0}>
        <EmptyState title={t("rightPanel.emptyTasksTitle")} detail={t("rightPanel.emptyTasksDetail")} />
      </If>
      <Each of={sections()} key={(s) => s.id}>
        {(sec) => {
          const isFolded = () => Boolean(foldedTaskSections()[sec().id]);
          const shownItems = () => sec().items;
          return (
            <View class="gap-0.5">
              <Button
                testID={`tasks-section-${sec().id}`}
                onPress={() =>
                  foldedTaskSections.update((prev) => ({ ...prev, [sec().id]: !prev[sec().id] }))
                }
                class={`h-8 self-start flex-row items-center gap-2 rounded-[10px] px-2 ${FILL.idle}`}
              >
                <FoldChevron open={!isFolded()} />
                <If when={sec().id === "resolved" || sec().id === "archived"}>
                  <Text class="text-[13px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {sec().id === "resolved"
                      ? t("rightPanel.completedCount", { count: sec().items.length })
                      : t("rightPanel.archivedCount", { count: sec().items.length })}
                  </Text>
                </If>
                <If when={sec().id !== "resolved" && sec().id !== "archived"}>
                  <Text class="text-[13px] text-muted-foreground">{sec().label}</Text>
                  <View class="h-[17px] min-w-[17px] items-center justify-center rounded-full bg-foreground/[0.08] px-1.5">
                    <Text class="font-mono text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{sec().items.length}</Text>
                  </View>
                </If>
              </Button>
              <If when={!isFolded()}>
                <View class="gap-0 pl-2.5">
                  <Each of={shownItems()} key={(t) => t.id}>
                    {(t, idx) => (
                      <BranchLineRow
                        todo={t()}
                        testID={`task-row-${t().id}`}
                        isLast={idx() === shownItems().length - 1}
                        active={activeTaskTodo()?.id === t().id}
                        selectable
                        selected={selectedTaskIds().has(t().id)}
                        selectionActive={selectedTodos().length > 0}
                        onToggleSelect={() => selectedTaskIds.update((prev) => toggleTaskSelection(prev, t().id))}
                        title={withLatinSpaces(t().title)}
                        subtitle={withLatinSpaces(rowDetail(t(), projectName(t().projectId)))}
                        onPress={() => openTask(t())}
                        onLongPress={() => openTaskMenu(t())}
                        onContextMenu={(e) => openTaskMenu(t(), e)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </TopBarScroll>
    <If when={selectedTodos().length > 0}>
      <TaskSelectionBar selected={selectedTodos()} onClear={() => selectedTaskIds.set(new Set())} />
    </If>
    </View>
  );
}

const OUTPUT_GRID = { gap: 10, tile: 190, most: 4, single: 460 };

function OutputsTab() {
  const width = signal(0);
  const sections = () =>
    (Object.keys(OUTPUT_TYPE_NAMES) as OutputType[])
      .map((type) => ({ type, items: outputs().filter((o) => o.type === type) }))
      .filter((section) => section.items.length > 0);
  const thumbnails = () => new Set(outputs().filter((o) => o.type === "page").slice(0, THUMBNAIL_LIMIT).map((o) => o.key));
  const columns = () => outputsGridColumns(width(), { gap: OUTPUT_GRID.gap, tile: OUTPUT_GRID.tile, max: OUTPUT_GRID.most });
  const tile = (type: OutputType, count: number) => {
    const raw =
      count === 1 && type !== "image"
        ? Math.min(width(), OUTPUT_GRID.single)
        : Math.floor((width() - OUTPUT_GRID.gap * (columns() - 1)) / columns()) - 1;
    return type === "page" ? Math.min(raw, quantizeThumbnailWidth(raw)) : raw;
  };
  const empty = () => outputs().length === 0;
  return (
    <TopBarScroll surface="panel" contentClass="grow px-3 pt-2 pb-6 gap-3">
      <If when={artifactStatus() === "loading" && empty()}>
        <SkeletonRows label={t("rightPanel.loadingOutputs")} />
      </If>
      <If when={artifactStatus() === "failed"}>
        <EmptyState title={t("rightPanel.outputsError")} action={{ label: t("rightPanel.retry"), onPress: () => void loadArtifactsForActiveView() }} />
      </If>
      <If when={artifactStatus() === "ready" && empty()}>
        <EmptyState title={t("rightPanel.emptyOutputsTitle")} detail={t("rightPanel.emptyOutputsDetail")} />
      </If>
      <View
        testID="outputs-list"
        class="gap-6"
        onLayout={(e) => {
          const next = quantizeThumbnailWidth(e.bounds.size.width);
          if (e.bounds.size.width > 0 && untracked(width) !== next) width.set(next);
        }}
      >
        <Each of={width() > 0 ? sections() : []} key={(section) => section.type}>
          {(section) => {
            const type = section().type;
            return (
              <View class="gap-2">
                <If when={sections().length > 1}>
                  <View testID={`outputs-section-${type}`} class="flex-row items-center gap-1.5 px-0.5">
                    <Text class="text-[13px] text-muted-foreground">{OUTPUT_TYPE_NAMES[type]}</Text>
                    <If when={section().items.length > 1}>
                      <Text class="text-[13px] text-muted-foreground/70" style={{ fontVariant: ["tabular-nums"] }}>{section().items.length}</Text>
                    </If>
                  </View>
                </If>
                <View class={type === "app" || type === "file" ? "gap-1.5" : "flex-row flex-wrap"} style={type === "app" || type === "file" ? {} : { gap: OUTPUT_GRID.gap }}>
                  <Each of={section().items} key={(o) => o.key}>
                    {(output) => {
                      if (output().todoId) return <TaskAppCard todoId={output().todoId!} width={Math.min(width(), OUTPUT_GRID.single)} />;
                      if (type === "file") return <OutputFile output={output()} width={Math.min(width(), OUTPUT_GRID.single)} />;
                      return <OutputCard output={output()} among={section().items} width={tile(type, section().items.length)} thumbnail={thumbnails().has(output().key)} />;
                    }}
                  </Each>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </TopBarScroll>
  );
}

function ComputerLiveTab(props: { tab: RightPanelTab; active?: boolean }) {
  return <ComputerLive computerId={props.tab.computerId ?? ""} initialControl={props.tab.initialControl} active={props.active} />;
}

function ComputersTab() {
  const offlineExpanded = signal(false);
  const allMachines = () => orderMachines(bootstrapData()?.machines ?? []);
  const desktopMachines = () => allMachines().filter((m) => !isMobileDevice(m) && !isMobileOrSimulatorMachine(m));
  const mobileMachines = () => allMachines().filter((m) => isMobileDevice(m) || isMobileOrSimulatorMachine(m));
  const onlineDesktopMachines = () => desktopMachines().filter((m) => Boolean(m.online));
  const offlineDesktopMachines = () => desktopMachines().filter((m) => !m.online);
  const connectedMobileMcps = () => {
    const connectors = parseConnectedLocalMcps(settingsCache().apps?.data);
    return localMcpPresetsForOs().filter((preset) => Boolean(findConnectedPreset(connectors, preset)));
  };
  const loadingFirst = () => computersLoading() && computers().length === 0;
  type MachineItem = ReturnType<typeof allMachines>[number];

  const machineSubtitleParts = (
    m: MachineItem,
    self: boolean,
    headless: boolean,
    desktop?: ReturnType<typeof machineSurfaces>[number],
  ): { os: string; state: string } => {
    const os = m.capabilities?.osPlatform?.toLowerCase() ?? "";
    const osLabel =
      os === "darwin"
        ? "macOS"
        : os === "linux"
          ? "Linux"
          : os === "win32"
            ? "Windows"
            : os === "ios"
              ? "iOS"
              : os === "android"
                ? "Android"
                : "";
    const state = !m.online
      ? machineActivity(m)
      : self
        ? t("rightPanel.local")
        : headless
          ? t("rightPanel.headless")
          : desktop
            ? desktop.available
              ? t("rightPanel.desktopDetail", { detail: desktop.detail })
              : desktop.detail
            : machineOsSummary(m);
    return { os: osLabel && !state.startsWith(osLabel) ? osLabel : "", state };
  };

  const renderMachineRow = (m: MachineItem) => {
    const self = () => isSelfMachine(m, selfMachineId());
    const headless = () => isHeadlessDesktop(m);
    const mobile = () => deviceEntryIconName(m) === "smartphone";
    const surfaces = () => machineSurfaces(m, computers(), { selfMachineId: selfMachineId() });
    const browserSurface = () => (mobile() ? undefined : surfaces().find((s) => s.id === "browser"));
    const desktopSurface = () => {
      if (loadingFirst() || self() || headless() || mobile()) return undefined;
      return surfaces().find((s) => s.id === "desktop");
    };
    const parts = () => machineSubtitleParts(m, self(), headless(), desktopSurface());
    return (
      <View
        testID={`computer-machine-${m.id}`}
        style={{ borderCurve: "continuous" }}
        class={`flex-row items-center gap-2.5 rounded-[12px] px-2.5 py-2 ${m.online ? FILL.idle : "opacity-60"}`}
      >
        <MachineMark machine={m} size={22} />
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-1.5">
            <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {deviceName(m)}
            </Text>
            <If when={self()}>
              <View class="rounded-full bg-foreground/[0.08] px-1.5 py-[1px]">
                <Text class="text-[11px] font-medium text-muted-foreground">{t("rightPanel.local")}</Text>
              </View>
            </If>
          </View>
          <View class="flex-row items-center gap-1">
            <If when={Boolean(parts().os)}>
              <Text class="font-mono text-[11px] text-muted-foreground">{parts().os}</Text>
              <Text class="text-[12px] text-muted-foreground">·</Text>
            </If>
            <Text class="shrink text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {parts().state}
            </Text>
          </View>
          <If when={!m.online && Boolean(machineOfflineCheckHint(m.offlineReason))}>
            <Text testID={`computer-machine-hint-${m.id}`} class="text-[11px] text-muted-foreground">
              {machineOfflineCheckHint(m.offlineReason)}
            </Text>
          </If>
        </View>
        <If when={Boolean(m.online) && !mobile()}>
          <View class="flex-row items-center gap-1.5">
            <MacButton
              testID={`machine-browser-${m.id}`}
              label={t("rightPanel.browser")}
              disabled={browserLaunchingMachineIds().has(m.id)}
              onPress={() => void openMachineBrowser({ id: m.id, name: deviceName(m) }, browserSurface()?.computerId)}
            />
            <If when={Boolean(desktopSurface())}>
              <MacButton
                testID={desktopSurface()?.computerId ? `screen-${desktopSurface()!.computerId}` : undefined}
                label={t("rightPanel.desktop")}
                disabled={!desktopSurface()?.available}
                onPress={() => {
                  const target = desktopSurface();
                  if (target?.computerId && target.available) {
                    launchComputerScreen(target.computerId, t("rightPanel.desktopTitle", { name: deviceName(m) }));
                  }
                }}
              />
            </If>
            <MacButton
              testID={`machine-terminal-${m.id}`}
              label={t("rightPanel.terminal")}
              onPress={() => addRightTab("terminal", { id: m.id, name: deviceName(m) })}
            />
          </View>
        </If>
        <StatusDot tone={m.online ? "running" : "neutral"} size={6} />
      </View>
    );
  };

  return (
    <TopBarScroll surface="panel" contentClass="grow px-3 pt-1 pb-6 gap-4">
      <If when={computersFailed()}>
        <View class="flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.04] py-1.5 pl-3 pr-1.5">
          <Text class="flex-1 text-[12px] text-muted-foreground">{t("rightPanel.computersError")}</Text>
          <MacButton label={t("rightPanel.retry")} onPress={() => void loadComputers()} />
        </View>
      </If>

      <View testID="computers-machines-section" class="gap-1.5">
        <View class="flex-row items-center justify-between px-2 pb-0.5">
          <View class="flex-row items-center gap-1.5">
            <Icon name="monitor" size={12} tone="muted" />
            <Text class="text-[12px] font-medium text-muted-foreground">{t("rightPanel.computersHeading")}</Text>
          </View>
          <Text class="text-[11px] text-muted-foreground"><Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{onlineDesktopMachines().length}</Text>{t("rightPanel.onlineCountSuffix")}</Text>
        </View>
        <DevicesEmptyOrLoading state={machineCollectionState(desktopMachines().length)} />
        <Each of={onlineDesktopMachines()} key={(m) => m.id}>
          {(m) => renderMachineRow(m())}
        </Each>
        <If when={offlineDesktopMachines().length > 0}>
          <View class="gap-1 pt-2">
            <Button
              testID="computers-offline-toggle"
              onPress={() => offlineExpanded.update((v) => !v)}
              style={{ borderCurve: "continuous" }}
              class={`h-8 flex-row items-center gap-1.5 rounded-[9px] px-2 ${FILL.idle}`}
            >
              <FoldChevron open={offlineExpanded()} />
              <Text class="text-[12px] text-muted-foreground">{t("rightPanel.offline")} · <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{offlineDesktopMachines().length}</Text></Text>
            </Button>
            <If when={offlineExpanded()}>
              <Each of={offlineDesktopMachines()} key={(m) => m.id}>
                {(m) => renderMachineRow(m())}
              </Each>
            </If>
          </View>
        </If>
      </View>

      <View testID="computers-mobile-section" class="gap-1.5">
        <View class="flex-row items-center justify-between px-2 pb-0.5">
          <View class="flex-row items-center gap-1.5">
            <Icon name="smartphone" size={12} tone="muted" />
            <Text class="text-[12px] font-medium text-muted-foreground">{t("rightPanel.mobileHeading")}</Text>
          </View>
          <If when={mobileMachines().length + connectedMobileMcps().length > 0}>
            <Text class="text-[11px] text-muted-foreground"><Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{mobileMachines().length + connectedMobileMcps().length}</Text>{t("rightPanel.mobileReadySuffix")}</Text>
          </If>
        </View>
        <Each of={mobileMachines()} key={(m) => m.id}>
          {(m) => {
            const target = () => toMobileDeviceTarget(m());
            return (
              <Button
                testID={`mobile-device-row-${m().id}`}
                accessibilityLabel={target().name}
                onPress={() => openMobileLiveTab(target())}
                style={{ borderCurve: "continuous" }}
                class={`flex-row items-center gap-2.5 rounded-[12px] px-2.5 py-2 ${target().online ? FILL.idle : "opacity-60"}`}
              >
                <MachineMark machine={m()} size={22} />
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                    {target().name}
                  </Text>
                  <Text class="shrink font-mono text-[11px] text-muted-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
                    {mobileDeviceMetaLine(target())}
                  </Text>
                </View>
                <StatusDot tone={target().online ? "running" : "neutral"} size={6} />
                <Icon name="chevron-right" size={12} tone="muted" />
              </Button>
            );
          }}
        </Each>
        <Each of={connectedMobileMcps()} key={(p) => p.id}>
          {(preset) => (
            <View
              testID={`computer-mobile-mcp-${preset().id}`}
              style={{ borderCurve: "continuous" }}
              class={`flex-row items-center gap-2.5 rounded-[12px] px-2.5 py-2 ${FILL.idle}`}
            >
              <If
                when={preset().id === "iphone-use"}
                else={
                  <View
                    style={{ borderCurve: "continuous" }}
                    class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] border-[0.5px] border-hairline bg-card"
                  >
                    <Mark src={mobileMcpIcon} style={{ width: 14, height: 14 }} />
                  </View>
                }
              >
                <View
                  style={{ borderCurve: "continuous" }}
                  class="h-[22px] w-[22px] shrink-0 items-center justify-center overflow-hidden rounded-[6px]"
                >
                  <Mark src={iphoneUseIcon} style={{ width: 22, height: 22 }} />
                </View>
              </If>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                  {preset().name}
                </Text>
                <Text class="shrink font-mono text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {[preset().command, ...preset().args].filter(Boolean).join(" ")}
                </Text>
              </View>
              <MacButton label={t("rightPanel.manage")} onPress={() => openSettings("machines")} />
              <StatusDot tone="running" size={6} />
            </View>
          )}
        </Each>
        <If when={mobileMachines().length === 0 && connectedMobileMcps().length === 0}>
          <View
            style={{ borderCurve: "continuous" }}
            class="flex-row items-center gap-2.5 rounded-[12px] bg-foreground/[0.03] px-2.5 py-2"
          >
            <View
              style={{ borderCurve: "continuous" }}
              class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] bg-foreground/[0.06]"
            >
              <Icon name="smartphone" size={15} tone="muted" />
            </View>
            <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {t("rightPanel.mobileConnectHint")}
            </Text>
            <MacButton testID="computers-mobile-setup" label={t("rightPanel.goSettings")} onPress={() => openSettings("machines")} />
          </View>
        </If>
      </View>
    </TopBarScroll>
  );
}

type RemotePty = { write: (d: string) => void; resize: (c: number, r: number) => void; close: () => void };

function TerminalTab(props: { tab: RightPanelTab }) {
  let term: TerminalRef | undefined;
  let child: ChildProcess | null = null;
  let remote: RemotePty | null = null;
  let da1Fallback: ReturnType<typeof createTerminalDa1Fallback> | null = null;
  let attempt = 0;
  let size = { cols: 80, rows: 24 };
  const state = signal<"starting" | "live" | "ended" | "failed">("starting");
  const problem = signal("");
  const connectAction = useFallibleAction({ resetOn: () => props.tab.id });

  const teardown = () => {
    attempt += 1;
    da1Fallback?.dispose();
    da1Fallback = null;
    child?.kill();
    child = null;
    remote?.close();
    remote = null;
  };
  const ended = (detail: string) => {
    problem.set(detail);
    state.set("ended");
  };

  const startLocal = (ref: TerminalRef, mine: number) => {
    const launch = resolveLocalShellLaunch({ os: currentPlatformOs(), envShell: process.env?.SHELL, cols: size.cols, rows: size.rows });
    if (!launch) throw new Error(t("rightPanel.terminalExited"));
    const proc = spawn(launch.command, launch.args, { cwd: homedir(), stdin: "pipe" });
    child = proc;
    const fallback = createTerminalDa1Fallback((reply) => {
      if (mine === attempt && child === proc) void proc.write(reply);
    });
    da1Fallback = fallback;
    proc.on("stdout", (chunk) => {
      fallback.onOutput(chunk);
      ref.write(chunk);
    });
    proc.on("stderr", (chunk) => ref.write(chunk));
    proc.on("exit", () => {
      if (mine !== attempt) return;
      fallback.dispose();
      if (da1Fallback === fallback) da1Fallback = null;
      child = null;
      ended(t("rightPanel.terminalExited"));
    });
    state.set("live");
  };

  const startRemote = async (ref: TerminalRef, machineId: string, mine: number) => {
    const host = hostConfig();
    if (!host) throw new Error(t("rightPanel.notConnected"));
    const info = await openMachinePtyToken(host, machineId, { sessionKey: `nsh-${props.tab.id}`, cwd: startingFolder(machineId), ...size });
    if (mine !== attempt) return;
    const fallback = createTerminalDa1Fallback((reply) => {
      if (mine === attempt && remote) remote.write(reply);
    });
    da1Fallback = fallback;
    const conn = await connectMachinePty(host, info, {
      onReady: () => mine === attempt && state.set("live"),
      onData: (chunk) => {
        fallback.onOutput(chunk);
        ref.write(chunk);
      },
      onClose: () => {
        if (mine !== attempt) return;
        fallback.dispose();
        if (da1Fallback === fallback) da1Fallback = null;
        remote = null;
        ended(t("rightPanel.connectionLost"));
      },
    });
    if (mine !== attempt) {
      fallback.dispose();
      return conn.close();
    }
    remote = conn;
    conn.resize(size.cols, size.rows);
  };

  const startingFolder = (machineId: string) => {
    const view = activeView();
    const projectId = view.kind === "coordinator" ? null : view.projectId;
    const project = bootstrapData()?.projects.find((p) => p.id === projectId);
    return (project?.localMachineId === machineId && project.localPath) || "~";
  };
  const ownRunner = () => (bootstrapData()?.machines ?? []).find((m) => m.online && isSelfMachine(m, selfMachineId()))?.id;

  const start = async (ref: TerminalRef) => {
    teardown();
    const mine = attempt;
    state.set("starting");
    const machineId = props.tab.machineId ?? ownRunner();
    const ok = await connectAction.run(
      async () => {
        if (machineId) await startRemote(ref, machineId, mine);
        else startLocal(ref, mine);
      },
      { fallbackError: t("rightPanel.cannotConnect", { target: props.tab.machineId ? ` ${props.tab.title}` : t("rightPanel.terminal") }) },
    );
    if (!ok && mine === attempt) {
      problem.set(connectAction.error() ?? "");
      state.set("failed");
    }
  };

  cleanup(teardown);
  effect(() => {
    if (state() === "live" && activeRightTabId() === props.tab.id) term?.focus();
  });

  return (
    <View testID="terminal-pane" class="flex-1">
      <Terminal
        ref={(ref) => {
          term = ref;
        }}
        onResize={(next) => {
          const first = attempt === 0;
          size = { cols: next.cols, rows: next.rows };
          if (first && term) void start(term);
          else remote?.resize(size.cols, size.rows);
        }}
        accessibilityLabel={t("rightPanel.terminal")}
        palette={terminalPalette(colorScheme() === "dark" ? "dark" : "light")}
        fontFamily={terminalFontFamily(currentPlatformOs())}
        scrollback={TERMINAL_SCROLLBACK}
        cursorClass="bg-foreground"
        cursorBlink
        onData={({ data }) => {
          da1Fallback?.onInput(data);
          if (remote) remote.write(data);
          else if (child) void child.write(data);
        }}
        class="flex-1 px-4 pt-1 pb-3"
      />
      <If when={state() === "starting" && props.tab.machineId}>
        <View class="flex-row items-center gap-2" style={{ position: "absolute", top: 4, left: 16 }}>
          <Spinner size={13} />
          <Text class="text-[12px] text-muted-foreground">{t("rightPanel.connecting", { title: rightTabTitle(props.tab) })}</Text>
        </View>
      </If>
      <If when={state() === "failed"}>
        <View testID="terminal-failed" class="absolute inset-0 items-center justify-center bg-background px-6">
          <InlineErrorSlot
            testID="terminal-failed-error"
            message={t("rightPanel.cannotConnect", { target: props.tab.machineId ? ` ${props.tab.title}` : t("rightPanel.terminal") })}
            detail={connectAction.error() ?? problem()}
            retryLabel={t("rightPanel.reconnect")}
            onRetry={() => term && void start(term)}
            onDismiss={connectAction.clearError}
          />
        </View>
      </If>
      <If when={state() === "ended"}>
        <View testID="terminal-ended" class="absolute left-3 right-3 top-1">
          <FloatingSurface preset="capsule" class="flex-row items-center gap-2 py-1 pl-4 pr-1">
            <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {problem()}
            </Text>
            <MacButton testID="terminal-restart" label={props.tab.machineId ? t("rightPanel.reconnect") : t("rightPanel.reopen")} onPress={() => term && void start(term)} />
          </FloatingSurface>
        </View>
      </If>
    </View>
  );
}

const TAB_ICON_ONLY_PX = 32;
const TAB_LABEL_MIN_PX = 104;
const TOOLBAR_ACTIONS_PX = 70;
const TOOLBAR_ACTION_PX = 28;

const runningApp = (): string | null => {
  const tab = rightOpen() ? activeRightTabObj() : null;
  const app = tab?.kind === "app" && tab.todoId ? taskAppOf(tab.todoId) : null;
  return app?.status === "running" && runsHere(app) ? tab!.todoId! : null;
};

const annotatable = (): string | null => {
  const active = rightOpen() ? activeRightTabObj() : null;
  if (!runningApp() && active?.outputItem?.markdown !== undefined) return null;
  const id = runningApp() ? appNoteId(runningApp()!) : active?.outputItem?.artifact.attachmentId;
  return id && noteTargetOf(id) ? id : null;
};

const toolbarWidth = () =>
  TOOLBAR_ACTIONS_PX +
  (annotatable() ? TOOLBAR_ACTION_PX : 0) +
  (runningApp() ? TOOLBAR_ACTION_PX : 0) +
  (activeHtmlPreviewTab() ? TOOLBAR_ACTION_PX * 2 : 0);
const TRACK_CHROME_PX = 40;

type TabDrag = { kind: "right-tab"; id: string };

function tabDragOf(value: unknown): TabDrag | null {
  const v = value as Partial<TabDrag> | null;
  return v?.kind === "right-tab" && typeof v.id === "string" ? (v as TabDrag) : null;
}

function RightTabPill(props: { tab: RightPanelTab; active: boolean; iconOnly: boolean; compact?: boolean; divider: boolean; nextId: string | null }) {
  const dropEdge = signal<"before" | "after" | null>(null);
  const taskTodo = () =>
    props.tab.kind === "task-thread" && props.tab.todoId
      ? allTodos().find((t) => t.id === props.tab.todoId)
      : undefined;
  const tabTitle = () => taskTodo()?.title ?? rightTabTitle(props.tab);
  const taskRuntime = () => executionEngineKey(taskTodo()?.execution);
  const tabMenu = (): MenuItem[] => {
    const todo = taskTodo();
    return [
      { label: t("rightPanel.close"), symbol: "xmark", onSelect: () => closeRightTab(props.tab.id) },
      {
        label: t("rightPanel.closeOthers"),
        disabled: rightTabs().length < 2,
        onSelect: () => {
          for (const t of rightTabs()) if (t.id !== props.tab.id) closeRightTab(t.id);
        },
      },
      ...(todo
        ? [
            { type: "separator" as const },
            { label: t("rightPanel.rename"), symbol: "pencil", onSelect: () => renamingTask.set(todo) },
            ...quotaResumeMenuItems(todo),
            { label: t("rightPanel.stopAndDone"), symbol: "checkmark.circle", onSelect: () => void runTodoAction(todo.id, "stop-and-done") },
            todo.archivedAt != null
              ? { label: t("rightPanel.restoreTask"), symbol: "arrow.uturn.backward", onSelect: () => void runTodoAction(todo.id, "unarchive") }
              : { label: t("rightPanel.archiveTask"), symbol: "archivebox", onSelect: () => void runTodoAction(todo.id, "archive") },
            { label: t("rightPanel.copyLink"), symbol: "link", onSelect: () => copyThreadLink({ kind: "worker", todoId: todo.id }) },
          ]
        : []),
    ];
  };
  return (
    <View
      testID={`right-pill-${props.tab.kind}`}
      role="tab"
      accessibilityState={{ selected: props.active }}
      dragValue={{ kind: "right-tab", id: props.tab.id } satisfies TabDrag}
      dragPreview={
        <View class="h-7 flex-row items-center gap-1.5 rounded-full bg-toolbar-tab px-3">
          <If when={hasEngineMark(taskRuntime())}>
            <EngineMark runtime={taskRuntime()} size={14} />
          </If>
          <If when={!hasEngineMark(taskRuntime())}>
            <Icon name={tabIconName(props.tab.kind)} size={16} tone="fg" />
          </If>
          <Text class="text-[13px] font-medium text-foreground">{tabTitle()}</Text>
        </View>
      }
      canDrop={(value) => {
        const drag = tabDragOf(value);
        return drag !== null && drag.id !== props.tab.id;
      }}
      onDragOver={(e) => dropEdge.set(e.x < e.width / 2 ? "before" : "after")}
      onDragLeave={() => dropEdge.set(null)}
      onDrop={(e) => {
        const drag = tabDragOf(e.value);
        dropEdge.set(null);
        if (drag) moveRightTab(drag.id, e.x < e.width / 2 ? props.tab.id : props.nextId);
      }}
      onContextMenu={(e) => openNativeMenu(tabMenu(), e.pagePosition)}
      class={`group h-7 flex-row items-center rounded-full data-dragging:opacity-40 ${
        props.iconOnly ? "w-8 shrink-0 justify-center" : "flex-1 min-w-0"
      } ${props.active ? `${surfaceShellClass("thumb")} ${lifecycle() === "active" ? "bg-toolbar-tab" : "bg-toolbar-tab/85"}` : "hover:bg-foreground/[0.055]"}`}
      style={props.active ? { ...SURFACE_PRESETS.thumb, borderCurve: "continuous" } : undefined}
    >
      <Button
        testID={props.tab.todoId ? `right-task-tab-${props.tab.todoId}` : undefined}
        accessibilityLabel={tabTitle()}
        onPressDown={() => activateRightTab(props.tab.id)}
        style={{ cursor: "default" }}
        class={`h-7 min-w-0 flex-1 flex-row items-center justify-center ${
          props.iconOnly ? "px-0" : props.compact ? "gap-1 pl-5 pr-3" : "gap-1 px-6"
        } ${dimmedBehind()}`}
      >
        <If when={hasEngineMark(taskRuntime())}>
          <EngineMark runtime={taskRuntime()} size={14} />
        </If>
        <If when={!hasEngineMark(taskRuntime())}>
          <Icon name={tabIconName(props.tab.kind)} size={16} tone={props.active ? "fg" : "muted"} />
        </If>
        <If when={!props.iconOnly}>
          <Text
            class={`min-w-0 shrink text-[13px] font-medium ${props.active ? "text-foreground" : "text-muted-foreground"}`}
            style={{ numberOfLines: 1, cursor: "default" }}
          >
            {tabTitle()}
          </Text>
        </If>
      </Button>
      <If when={!props.iconOnly}>
        <Button
          testID={`right-close-tab-${props.tab.id}`}
          accessibilityLabel={t("rightPanel.closeNamed", { title: tabTitle() })}
          onPress={() => closeRightTab(props.tab.id)}
          style={{ position: "absolute", left: 5, top: 5 }}
          class="h-[18px] w-[18px] items-center justify-center rounded-full opacity-0 group-hover:opacity-100 hover:bg-foreground/[0.12] active:bg-foreground/[0.16]"
        >
          <Icon name="close" size={12} tone="muted" />
        </Button>
      </If>
      <If when={props.divider}>
        <View class="h-3.5 w-px bg-foreground/[0.12]" style={{ position: "absolute", right: -1, top: 7, pointerEvents: "none" }} />
      </If>
      <If when={dropEdge()}>
        {(edge) => (
          <View
            class="w-[2px] rounded-full bg-foreground/60"
            style={{ position: "absolute", top: 5, bottom: 5, pointerEvents: "none", ...(edge() === "before" ? { left: -2 } : { right: -2 }) }}
          />
        )}
      </If>
    </View>
  );
}

const CHROME_SLIDE: LayoutAnimationAnimation = {
  type: "bezier",
  duration: PANEL_SLIDE_MS,
  bezier: [0.16, 1, 0.3, 1],
};

export function RightToolbar() {
  const windowRightInset = () => hostWindow().titleBar().right;
  let toolbarEl: ViewRef | undefined;
  let pillEl: ViewRef | undefined;
  let prevOpen: boolean | null = null;
  let prevWidth: number | null = null;
  let prevZoom: number | null = null;
  effect(() => {
    const open = rightOpen();
    const width = toolbarWidth();
    const zoom = appZoom();
    const resizing = panelResizing();
    const changed =
      prevOpen !== null &&
      prevWidth !== null &&
      (prevOpen !== open || Math.abs(width - prevWidth) >= 1);
    const zoomChanged = prevZoom !== null && prevZoom !== zoom;
    if (changed && !zoomChanged && !reduceMotion() && !resizing) {
      toolbarEl?.animateLayout(CHROME_SLIDE);
      pillEl?.animateLayout(CHROME_SLIDE);
    }
    prevOpen = open;
    prevWidth = width;
    prevZoom = zoom;
  });
  return (
    <If when={!mediaViewer()}>
      <View ref={(el) => { toolbarEl = el; }} testID="right-toolbar" style={{ position: "absolute", top: 8, right: 10 + windowRightInset(), zIndex: 2 }}>
        <GlassPillGroup surfaceRef={(el) => { pillEl = el; }}>
          <If when={annotatable()}>
            {(id) => (
              <GlassIconButton
                testID="right-annotate-btn"
                icon="message"
                active={annotating() === id()}
                disabled={!readySurfaces().includes(id())}
                accessibilityLabel={annotating() === id() ? t("annotate.stop") : t("annotate.start")}
                tooltip={annotating() === id() ? t("annotate.stop") : t("annotate.start")}
                tooltipPlacement="bottom"
                tooltipTestID="tooltip-right-annotate"
                onPress={() => annotating.set(annotating() === id() ? null : id())}
              />
            )}
          </If>
          <If when={activeHtmlPreviewTab()}>
            {(tab) => (
              <GlassIconButton
                testID="right-viewport-btn"
                icon={tabViewportOf(tab().id) === "mobile" ? "monitor" : "smartphone"}
                active={tabViewportOf(tab().id) === "mobile"}
                accessibilityLabel={tabViewportOf(tab().id) === "mobile" ? t("outputPreview.toggleDesktop") : t("outputPreview.toggleMobile")}
                tooltip={tabViewportOf(tab().id) === "mobile" ? t("outputPreview.toggleDesktop") : t("outputPreview.toggleMobile")}
                tooltipPlacement="bottom"
                tooltipTestID="tooltip-right-viewport"
                onPress={() => toggleTabViewport(tab().id)}
              />
            )}
          </If>
          <If when={activeHtmlPreviewTab()}>
            {(tab) => (
              <GlassIconButton
                testID="right-output-menu"
                icon="ellipsis-vertical"
                accessibilityLabel={t("outputPreview.more")}
                tooltip={t("outputPreview.more")}
                tooltipPlacement="bottom"
                tooltipTestID="tooltip-right-output-menu"
                menu={() => outputPreviewMenu(tab())}
              />
            )}
          </If>
          <If when={runningApp()}>
            {(id) => <GlassIconButton testID="right-app-menu" icon="ellipsis-vertical" accessibilityLabel={t("taskApp.more")} tooltip={t("taskApp.more")} tooltipPlacement="bottom" tooltipTestID="tooltip-right-app-menu" menu={() => appMenu(id())} />}
          </If>
          <If when={rightOpen()}>
            <GlassIconButton
              testID="right-expand-btn"
              icon={rightExpanded() ? "minimize" : "maximize"}
              accessibilityLabel={rightExpanded() ? t("rightPanel.restorePanel") : t("rightPanel.expandPanel")}
              tooltip={rightExpanded() ? t("rightPanel.restorePanel") : t("rightPanel.expandPanel")}
              tooltipKeys={SHORTCUTS.toggleRightExpand.keys}
              tooltipPlacement="bottom"
              tooltipTestID="tooltip-right-expand"
              onPress={() => toggleRightExpanded()}
            />
          </If>
          <PanelToggleButton
            side="right"
            shown={rightSlide.shown}
            testID={rightOpen() ? "right-close-btn" : "right-toggle-btn"}
            accessibilityLabel={rightOpen() ? t("rightPanel.collapsePanel") : t("rightPanel.openPanel")}
            tooltip={rightOpen() ? t("rightPanel.collapsePanel") : t("rightPanel.openPanel")}
            tooltipKeys={SHORTCUTS.toggleRightPanel.keys}
            tooltipPlacement="bottom"
            tooltipTestID="tooltip-right-toggle"
            onPress={toggleRightPanel}
          />
        </GlassPillGroup>
      </View>
    </If>
  );
}

function RightTabTrack(props: { collapsedLeftReserve?: number }) {
  const windowRightInset = () => hostWindow().titleBar().right;
  const leftInset = () => (rightExpanded() && !sidebarOpen() ? (props.collapsedLeftReserve ?? 10) : 10);
  const rightInset = () => 10 + windowRightInset() + toolbarWidth();
  const measuredTrackWidth = signal(0);
  const trackWidth = () => {
    const measured = measuredTrackWidth();
    if (measured > 0) return measured;
    return Math.max(0, rightWidth() - leftInset() - rightInset());
  };
  const tabSpace = () => Math.max(0, trackWidth() - TRACK_CHROME_PX);
  const isCompactPill = () => tabSpace() < 116;
  const compact = () => rightTabs().length * TAB_LABEL_MIN_PX > tabSpace();
  const overflow = () =>
    rightTabs().length > 1 && (rightTabs().length - 1) * TAB_ICON_ONLY_PX + TAB_LABEL_MIN_PX > tabSpace();
  const visibleTabs = () => {
    const tabs = rightTabs();
    if (!overflow()) return tabs;
    const count = Math.max(1, 1 + Math.floor((tabSpace() - 32 - TAB_LABEL_MIN_PX) / TAB_ICON_ONLY_PX));
    const last = Math.max(
      count - 1,
      tabs.findIndex((t) => t.id === activeRightTabId()),
    );
    return tabs.slice(last - count + 1, last + 1);
  };
  const nextIdOf = (id: string) => {
    const tabs = rightTabs();
    return tabs[tabs.findIndex((t) => t.id === id) + 1]?.id ?? null;
  };
  let trackEl: ViewRef | undefined;
  let prevLeft: number | null = null;
  let prevRight: number | null = null;
  let prevZoom: number | null = null;
  effect(() => {
    const left = leftInset();
    const right = rightInset();
    const zoom = appZoom();
    const resizing = panelResizing();
    const moved =
      prevLeft !== null &&
      prevRight !== null &&
      (Math.abs(left - prevLeft) >= 1 || Math.abs(right - prevRight) >= 1);
    const zoomChanged = prevZoom !== null && prevZoom !== zoom;
    if (moved && !zoomChanged && !reduceMotion() && !resizing) {
      trackEl?.animateLayout(CHROME_SLIDE);
    }
    prevLeft = left;
    prevRight = right;
    prevZoom = zoom;
  });

  return (
    <View
      ref={(el) => { trackEl = el; }}
      testID="right-tab-track"
      onLayout={(e) => {
        const next = Math.round(e.bounds.size.width);
        if (next > 0 && Math.abs(next - untracked(measuredTrackWidth)) >= 1) measuredTrackWidth.set(next);
      }}
      style={{
        pointerEvents: rightOpen() ? "auto" : "none",
        ...SURFACE_PRESETS.track,
        position: "absolute",
        top: 8,
        left: leftInset(),
        right: rightInset(),
        zIndex: 2,
      }}
      class={`h-9 flex-row items-center gap-0.5 px-1 ${surfaceShellClass("track")}`}
    >
      <View class="min-w-0 flex-1 flex-row items-center gap-0.5">
        <Each of={visibleTabs()} key={(t) => t.id}>
          {(tab, index) => {
            const isActive = () => activeRightTabId() === tab().id;
            const following = () => visibleTabs()[index() + 1];
            return (
              <RightTabPill
                tab={tab()}
                active={isActive()}
                iconOnly={compact() && !isActive()}
                compact={isCompactPill()}
                divider={!isActive() && Boolean(following()) && following()?.id !== activeRightTabId()}
                nextId={nextIdOf(tab().id)}
              />
            );
          }}
        </Each>
      </View>
      <If when={overflow()}>
        <MenuButton
          testID="right-tab-list"
          accessibilityLabel={t("rightPanel.allTabs")}
          items={() => rightTabs().map((t) => ({
            label: rightTabTitle(t),
            checked: t.id === activeRightTabId(),
            onSelect: () => activateRightTab(t.id),
          }))}
          class="h-7 w-7 shrink-0 items-center justify-center rounded-full"
        >
          <Icon name="chevron-down" size={16} tone="fg" />
        </MenuButton>
      </If>
      <View class={dimmedBehind()}>
        <NewTabMenu />
      </View>
    </View>
  );
}

export function RightTabBody(props: { tab: RightPanelTab; active?: boolean }) {
  const kind = props.tab.kind;
  if (kind === "new-tab") return <NewTabPage />;
  if (kind === "tasks") return <TasksTab />;
  if (kind === "outputs") return <OutputsTab />;
  if (kind === "app") return props.tab.todoId ? <TaskAppTab todoId={props.tab.todoId} active={props.active} /> : null;
  if (kind === "output-preview") return <OutputPreviewTab tab={props.tab} active={props.active} />;
  if (kind === "browser") return <BrowserTab active={props.active} />;
  if (kind === "computers") return <ComputersTab />;
  if (kind === "computer-live") return <ComputerLiveTab tab={props.tab} active={props.active} />;
  if (kind === "mobile-live") return props.tab.mobileDevice ? <MobileLiveTab device={props.tab.mobileDevice} initialControl={props.tab.mobileInitialControl} active={props.active} /> : null;
  if (kind === "terminal") return <TerminalTab tab={props.tab} />;
  if (kind === "memory") return <MemoryPanel />;
  if (kind === "side-chat") return <SideChatTab scope={props.tab.sideChatScope} active={props.active} />;
  return props.tab.todoId ? <TaskThreadTab todoId={props.tab.todoId} active={props.active} /> : null;
}

export function RightPanel(props?: { collapsedLeftReserve?: number }) {
  const activeId = () => activeRightTabObj()?.id ?? "";
  let keepAliveOrder: string[] = [];
  const mountedTabs = computed(
    () => {
      const active = activeId();
      const visited = visitedRightTabIds();
      const tabs = rightTabs();
      keepAliveOrder = reconcileKeepAliveTabIds(keepAliveOrder, tabs, active || null);
      const keepAliveSet = new Set(keepAliveOrder);
      return tabs.filter((t) =>
        isKeepAliveTabKind(t.kind)
          ? keepAliveSet.has(t.id) || (t.kind === "terminal" && visited.size === 0)
          : t.id === active || visited.has(t.id),
      );
    },
    {
      equals: (a, b) => a.length === b.length && a.every((tab, idx) => tab === b[idx]),
    },
  );
  return (
    <View
      testID="right-panel"
      class="flex-1 border-l-[0.5px] border-border bg-panel"
    >
      <TopBar />
      <View class="flex-1">
        <Each of={mountedTabs()} key={(t) => t.id}>
          {(tab) => {
            const isActive = () => rightOpen() && activeId() === tab().id;
            return (
              <View testID={isKeepAliveTabKind(tab().kind) ? `right-keepalive-${tab().id}` : undefined} class="flex-1" style={{ display: activeId() === tab().id ? "flex" : "none" }}>
                <RightTabBody tab={tab()} active={isActive()} />
              </View>
            );
          }}
        </Each>
      </View>
      <RightTabTrack collapsedLeftReserve={props?.collapsedLeftReserve} />
    </View>
  );
}
