import { MemoryPanel } from "./Memories";
import { homedir } from "os";
import { spawn, type ChildProcess } from "process";
import { cleanup, Image, signal, Text, View, WebView } from "nsh";
import { Button, Terminal, type TerminalRef } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { connectMachinePty, openMachinePtyToken } from "../api/cairn-client";
import type { RightPanelTab, RightPanelTabKind, RightTabId } from "../api/types";
import { buildComputerViewerHtml } from "../lib/computer-viewer-html";
import { OUTPUT_TYPE_NAMES, type OutputType } from "../lib/outputs";
import {
  appBrowsers,
  isHeadlessDesktop,
  isSelfMachine,
  machineOsSummary,
  machineSurfaces,
  orderMachines,
} from "../lib/machine-surfaces";
import { deviceName } from "../lib/format";
import { taskStanding, taskTone, withLatinSpaces } from "../lib/task-standing";
import {
  RIGHT_TAB_LABELS,
  activeView,
  activateRightTab,
  activeRightTabId,
  activeRightTabObj,
  addRightTab,
  appZoom,
  artifactStatus,
  outputs,
  outputType,
  bootstrapData,
  closeRightTab,
  computers,
  computerScreenSessions,
  computersFailed,
  computersLoading,
  hostConfig,
  launchComputerScreen,
  loadArtifactsForActiveView,
  loadComputers,
  moveRightTab,
  openingScreenId,
  openNativeMenu,
  rightExpanded,
  rightOpen,
  rightTabs,
  selectView,
  selfMachineId,
  setRightTab,
  tasksBySection,
  toggleComputerControl,
  toggleRightExpanded,
  toggleRightPanel,
} from "../store/app-store";
import { OutputCard } from "./MessageAttachments";
import { PageView } from "./LiveBlocks";
import { dimmedBehind } from "../ui/app-focus";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon, MachineMark } from "../ui/icons";
import { SkeletonRows, Spinner } from "../ui/loading";
import { OptionRow } from "../ui/option-row";
import {
  PanelToggleButton,
  BranchLineRow,
  GlassIconButton,
  GlassPillGroup,
  KeyCap,
  MacButton,
  NativePopover,
  NativePressButton,
  StatusDot,
} from "../ui/primitives";
import { rightSlide } from "../ui/panel-slide";
import { EmptyState } from "../ui/search-field";
import { openTaskMenu } from "../ui/task-menu";
import {
  DOT_CHIN_SHADOW,
  DOT_CONTROL_BLUE,
  DOT_PILL_SHADOW,
  DOT_VIEWPORT_SHADOW,
  FILL,
  OPTION_ROW,
  SURFACE_PRESETS,
  surfaceShellClass,
} from "../ui/surface-tokens";
import { TopBar, TopBarScroll } from "../ui/top-bar";

const RIGHT_TAB_DEFS: { id: RightTabId; label: string; icon: string; keys: string[] }[] = [
  { id: "tasks", label: RIGHT_TAB_LABELS.tasks, icon: "layers", keys: ["⌥", "⇧", "⌘", "T"] },
  { id: "outputs", label: RIGHT_TAB_LABELS.outputs, icon: "box", keys: ["⌥", "⇧", "⌘", "O"] },
  { id: "computers", label: RIGHT_TAB_LABELS.computers, icon: "monitor", keys: ["⌥", "⇧", "⌘", "C"] },
  { id: "terminal", label: RIGHT_TAB_LABELS.terminal, icon: "terminal", keys: ["⌃", "⇧", "`"] },
  { id: "memory", label: RIGHT_TAB_LABELS.memory, icon: "sparkles", keys: ["⌥", "⇧", "⌘", "M"] },
];

function tabIconName(kind: RightPanelTabKind): string {
  switch (kind) {
    case "tasks":
      return "layers";
    case "outputs":
      return "box";
    case "output-preview":
      return "globe";
    case "computers":
    case "computer-live":
      return "monitor";
    case "terminal":
      return "terminal";
    case "memory":
      return "sparkles";
    case "new-tab":
      return "plus";
  }
}

function KeyCaps(props: { keys: readonly string[] }) {
  return (
    <View class="flex-row gap-[3px]">
      <Each of={props.keys} key={(k) => k}>{(k) => <KeyCap label={k()} />}</Each>
    </View>
  );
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
          trailing={<KeyCaps keys={t().keys} />}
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
          accessibilityLabel="新增右侧标签页"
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

function TasksTab() {
  const foldedSections = signal<Record<string, boolean>>({ resolved: true });
  const sections = () => tasksBySection();

  return (
    <TopBarScroll contentClass="grow px-3 pt-1 pb-6 gap-3">
      <If when={sections().length === 0}>
        <EmptyState title="还没有任务" detail="在对话里交代一件事，任务会出现在这里。" />
      </If>
      <Each of={sections()} key={(s) => s.id}>
        {(sec) => {
          const isFolded = () => Boolean(foldedSections()[sec().id]);
          const shownItems = () => sec().items;
          return (
            <View class="gap-0.5">
              <Button
                testID={`tasks-section-${sec().id}`}
                onPress={() =>
                  foldedSections.update((prev) => ({ ...prev, [sec().id]: !prev[sec().id] }))
                }
                class={`h-8 self-start flex-row items-center gap-2 rounded-[10px] px-2 ${FILL.idle}`}
              >
                <FoldChevron open={!isFolded()} />
                <Text class="text-[13px] text-muted-foreground">{sec().label}</Text>
                <View class="h-[17px] min-w-[17px] items-center justify-center rounded-full bg-foreground/[0.08] px-1.5">
                  <Text class="text-[11px] text-muted-foreground">{sec().items.length}</Text>
                </View>
              </Button>
              <If when={!isFolded()}>
                <View class="gap-0 pl-2.5">
                  <Each of={shownItems()} key={(t) => t.id}>
                    {(t, idx) => (
                      <BranchLineRow
                        testID={`task-row-${t().id}`}
                        isLast={idx() === shownItems().length - 1}
                        active={(() => {
                          const view = activeView();
                          return view.kind === "worker" && view.todoId === t().id;
                        })()}
                        title={withLatinSpaces(t().title)}
                        subtitle={withLatinSpaces(taskStanding(t()))}
                        tone={taskTone(t())}
                        runtime={t().execution?.runtime}
                        onPress={() =>
                          selectView({ kind: "worker", todoId: t().id, projectId: t().projectId })
                        }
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
  );
}

const THUMBNAIL_LIMIT = 6;

function OutputsTab() {
  const width = signal(0);
  const types = () => (Object.keys(OUTPUT_TYPE_NAMES) as OutputType[]).filter((t) => outputs().some((o) => o.type === t));
  const chosen = () => {
    const type = outputType();
    return type !== "all" && types().includes(type) ? type : "all";
  };
  const shown = () => outputs().filter((o) => chosen() === "all" || o.type === chosen());
  const thumbnails = () => new Set(shown().filter((o) => o.type === "page").slice(0, THUMBNAIL_LIMIT).map((o) => o.key));
  const label = () => {
    const type = chosen();
    return type === "all" ? "全部" : OUTPUT_TYPE_NAMES[type];
  };
  const empty = () => outputs().length === 0;
  return (
    <TopBarScroll contentClass="grow px-3 pt-1 pb-6 gap-3">
      <If when={!empty()}>
        <NativePressButton
          testID="output-type"
          accessibilityLabel={`成果类型：${label()}`}
          onPressDown={() =>
            openNativeMenu(
              (["all", ...types()] as const).map((type) => ({
                label: type === "all" ? "全部" : OUTPUT_TYPE_NAMES[type],
                checked: chosen() === type,
                onSelect: () => outputType.set(type),
              })),
            )
          }
          class={`h-7 flex-row items-center gap-1 self-start rounded-[8px] px-2 ${FILL.idle}`}
        >
          <Text class="text-[13px] text-muted-foreground">{label()}</Text>
          <Icon name="chevron-down" size={16} tone="muted" />
        </NativePressButton>
      </If>
      <If when={artifactStatus() === "loading" && empty()}>
        <SkeletonRows label="正在加载成果" />
      </If>
      <If when={artifactStatus() === "failed"}>
        <EmptyState title="成果没有加载出来" action={{ label: "重试", onPress: () => void loadArtifactsForActiveView() }} />
      </If>
      <If when={artifactStatus() === "ready" && empty()}>
        <EmptyState title="还没有成果" detail="这个对话做出的网页、图片和文件会出现在这里。" />
      </If>
      <View class="gap-4" onLayout={(e) => width.set(Math.round(e.bounds.size.width))}>
        <Each of={width() > 0 ? shown() : []} key={(o) => o.key}>
          {(output) => (
            <OutputCard output={output()} among={shown()} width={Math.min(width(), 460)} thumbnail={thumbnails().has(output().key)} />
          )}
        </Each>
      </View>
    </TopBarScroll>
  );
}

function OutputPreviewTab(props: { tab: RightPanelTab }) {
  const loaded = signal(false);
  return (
    <If when={props.tab.outputItem}>
      {(art) => (
        <View testID="outputs-webview-container" class="flex-1">
          <PageView testID="sandbox-webview" html={art().html} onLoad={() => loaded.set(true)} />
          <If when={!loaded()}>
            <View class="items-center justify-center bg-panel" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
              <Spinner size={18} />
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

const CHIN_EAR_LEFT_URI = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><path d="M0 0 L18 0 L18 18 A18 18 0 0 0 0 0 Z" fill="${DOT_CONTROL_BLUE}"/></svg>`,
)}`;

const CHIN_EAR_RIGHT_URI = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><path d="M0 0 L18 0 A18 18 0 0 0 0 18 Z" fill="${DOT_CONTROL_BLUE}"/></svg>`,
)}`;

function surfaceBranchUri(isLast: boolean, height: number): string {
  const mid = height / 2;
  const stroke = "#00000024";
  const path = isLast
    ? `M8 0 V${mid - 6} Q8 ${mid} 14 ${mid} H20`
    : `M8 0 V${height} M8 ${mid - 6} Q8 ${mid} 14 ${mid} H20`;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 ${height}" fill="none"><path d="${path}" stroke="${stroke}" stroke-width="1" stroke-linecap="round"/></svg>`,
  )}`;
}

function streamRingUri(width: number, height: number, progress: number): string {
  const r = 13;
  const inset = 1.5;
  const rw = Math.max(2, width - inset * 2);
  const rh = Math.max(2, height - inset * 2);
  const perim = Math.round(2 * (rw + rh));
  const seg = Math.round(perim * 0.42);
  const offset = Math.round(-perim * progress);
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" fill="none"><rect x="${inset}" y="${inset}" width="${rw}" height="${rh}" rx="${r}" ry="${r}" stroke="${DOT_CONTROL_BLUE}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${seg} ${perim}" stroke-dashoffset="${offset}"/></svg>`,
  )}`;
}

function ComputerLiveTab(props: { tab: RightPanelTab }) {
  const cid = () => props.tab.computerId ?? "";
  const session = () => computerScreenSessions()[cid()];
  const switching = signal(false);
  const streamProgress = signal<number | null>(null);
  const paneSize = signal({ width: 420, height: 680 });
  let streamTimer: ReturnType<typeof setInterval> | null = null;

  const stopStream = () => {
    if (streamTimer !== null) {
      clearInterval(streamTimer);
      streamTimer = null;
    }
    streamProgress.set(null);
  };
  cleanup(stopStream);

  const viewerHtml = () => {
    const s = session();
    if (!s) return "";
    return buildComputerViewerHtml({
      wsUrl: s.wsUrl,
      wsProtocols: s.info.wsProtocols ?? [],
      title: s.title,
      interactive: s.interactive,
    });
  };
  const isWide = () => paneSize().width >= 500;
  const frameWidth = () => {
    const size = paneSize();
    const horizPad = isWide() ? 32 : 18;
    const vertReserve = isWide() ? 104 : 108;
    const availW = Math.max(220, size.width - horizPad * 2);
    const availH = Math.max(150, size.height - vertReserve);
    return Math.min(availW, Math.round(availH * 1.6), 920);
  };
  const frameHeight = () => Math.round(frameWidth() / 1.6);

  const toggle = async () => {
    if (switching()) return;
    switching.set(true);
    try {
      await toggleComputerControl(cid());
    } finally {
      switching.set(false);
    }
  };

  const takeoverWithStream = async () => {
    if (switching() || session()?.interactive) return;
    if (streamTimer !== null) clearInterval(streamTimer);
    let step = 0;
    streamProgress.set(0);
    streamTimer = setInterval(() => {
      step += 1;
      if (step >= 10) {
        stopStream();
        return;
      }
      streamProgress.set(step / 10);
    }, 28);
    await toggle();
    stopStream();
  };

  return (
    <If when={session()}>
      {(s) => (
        <View
          testID="computer-live-container"
          onLayout={(e) => paneSize.set(e.bounds.size)}
          class="relative flex-1 items-center justify-center bg-background"
        >
          <If when={s().interactive}>
            <Button
              testID="computer-live-backdrop"
              accessibilityLabel="点外侧交还控制权"
              onPress={() => void toggle()}
              class="w-full flex-1"
            >
              <View class="flex-1" />
            </Button>
          </If>

          <View class="flex-row items-center justify-center" style={{ width: "100%" }}>
            <If when={s().interactive}>
              <Button
                accessibilityLabel="点外侧交还控制权"
                onPress={() => void toggle()}
                class="flex-1 self-stretch"
              >
                <View class="flex-1" />
              </Button>
            </If>
            <View class="items-center">
            <If when={!s().interactive}>
              <View class="items-center">
                <View
                  style={{
                    width: frameWidth(),
                    height: frameHeight(),
                    borderRadius: 13,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: streamProgress() !== null ? DOT_CONTROL_BLUE : "#e2e4e8",
                    overflow: "hidden",
                    backgroundColor: "#484a4d",
                    boxShadow: DOT_VIEWPORT_SHADOW,
                  }}
                >
                  <WebView
                    testID="computer-live-webview"
                    html={viewerHtml()}
                    class="flex-1"
                    onMessage={(e) => {
                      try {
                        const msg = JSON.parse(e.data) as { type?: string };
                        if (msg.type === "takeover") void takeoverWithStream();
                      } catch {}
                    }}
                  />
                  <Button
                    testID="computer-live-takeover-overlay"
                    accessibilityLabel="点击画面接管控制权"
                    onPress={() => void takeoverWithStream()}
                    style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  >
                    <View class="flex-1" />
                  </Button>
                  <If when={streamProgress() !== null}>
                    <Image
                      src={streamRingUri(frameWidth(), frameHeight(), streamProgress() ?? 0)}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: frameWidth(),
                        height: frameHeight(),
                        pointerEvents: "none",
                      }}
                    />
                  </If>
                </View>

                <View
                  testID="computer-live-observe-pill"
                  class="mt-3.5 flex-row items-center gap-3 rounded-full bg-white py-1.5 pl-4 pr-1.5"
                  style={{ boxShadow: DOT_PILL_SHADOW }}
                >
                  <Text class="text-[13px] font-medium text-[#1c1e21]">Cairn 正在控制</Text>
                  <Button
                    testID="computer-live-control"
                    disabled={switching()}
                    onPress={() => void takeoverWithStream()}
                    class="h-7 flex-row items-center gap-1.5 rounded-full bg-[#1c1e21] px-3.5 hover:bg-foreground/80"
                  >
                    <If when={switching()}>
                      <Spinner size={11} />
                    </If>
                    <Text class="text-[12.5px] font-medium text-white">接管</Text>
                  </Button>
                </View>
              </View>
            </If>

            <If when={s().interactive && !isWide()}>
              <View
                testID="computer-live-narrow-bar"
                style={{
                  width: frameWidth() + 5,
                  borderRadius: 14,
                  borderCurve: "continuous",
                  padding: 2.5,
                  backgroundColor: DOT_CONTROL_BLUE,
                  boxShadow: DOT_VIEWPORT_SHADOW,
                }}
              >
                <View
                  style={{
                    width: frameWidth(),
                    height: frameHeight(),
                    borderTopLeftRadius: 11.5,
                    borderTopRightRadius: 11.5,
                    borderCurve: "continuous",
                    overflow: "hidden",
                    backgroundColor: "#484a4d",
                  }}
                >
                  <WebView testID="computer-live-webview" html={viewerHtml()} class="flex-1" />
                </View>
                <View class="h-[46px] flex-row items-center justify-center gap-3 px-4">
                  <Text class="text-[13px] font-medium text-white">你正在控制</Text>
                  <Button
                    testID="computer-live-control"
                    disabled={switching()}
                    onPress={() => void toggle()}
                    class="h-7 flex-row items-center gap-1.5 rounded-full bg-white/[0.22] px-3.5 hover:bg-white/[0.2]"
                  >
                    <If when={switching()}>
                      <Spinner size={11} />
                    </If>
                    <Text class="text-[12.5px] font-medium text-white">交还控制权</Text>
                  </Button>
                </View>
              </View>
            </If>

            <If when={s().interactive && isWide()}>
              <View testID="computer-live-wide-chin" class="items-center">
                <View
                  style={{
                    width: frameWidth() + 5,
                    borderRadius: 14,
                    borderCurve: "continuous",
                    padding: 2.5,
                    backgroundColor: DOT_CONTROL_BLUE,
                    boxShadow: DOT_VIEWPORT_SHADOW,
                  }}
                >
                  <View
                    style={{
                      width: frameWidth(),
                      height: frameHeight(),
                      borderRadius: 11.5,
                      borderCurve: "continuous",
                      overflow: "hidden",
                      backgroundColor: "#484a4d",
                    }}
                  >
                    <WebView testID="computer-live-webview" html={viewerHtml()} class="flex-1" />
                  </View>
                </View>
                <View class="flex-row items-start" style={{ marginTop: -1 }}>
                  <Image src={CHIN_EAR_LEFT_URI} style={{ width: 18, height: 18 }} />
                  <View
                    class="h-[40px] flex-row items-center gap-3 rounded-b-[18px] px-4"
                    style={{
                      backgroundColor: DOT_CONTROL_BLUE,
                      boxShadow: DOT_CHIN_SHADOW,
                    }}
                  >
                    <Text class="text-[13px] font-medium text-white">你正在控制</Text>
                    <Button
                      testID="computer-live-control"
                      disabled={switching()}
                      onPress={() => void toggle()}
                      class="h-7 flex-row items-center gap-1.5 rounded-full bg-white/[0.22] px-3.5 hover:bg-white/[0.2]"
                    >
                      <If when={switching()}>
                        <Spinner size={11} />
                      </If>
                      <Text class="text-[12.5px] font-medium text-white">交还控制权</Text>
                    </Button>
                  </View>
                  <Image src={CHIN_EAR_RIGHT_URI} style={{ width: 18, height: 18 }} />
                </View>
              </View>
            </If>
          </View>
            <If when={s().interactive}>
              <Button
                accessibilityLabel="点外侧交还控制权"
                onPress={() => void toggle()}
                class="flex-1 self-stretch"
              >
                <View class="flex-1" />
              </Button>
            </If>
          </View>
          <If when={s().interactive}>
            <Button
              accessibilityLabel="点外侧交还控制权"
              onPress={() => void toggle()}
              class="w-full flex-1"
            >
              <View class="flex-1" />
            </Button>
          </If>
        </View>
      )}
    </If>
  );
}

function ComputersTab() {
  const offlineExpanded = signal(false);
  const allMachines = () => orderMachines(bootstrapData()?.machines ?? []);
  const onlineMachines = () => allMachines().filter((m) => Boolean(m.online));
  const offlineMachines = () => allMachines().filter((m) => !m.online);
  const browsers = () => appBrowsers(computers());
  const loadingFirst = () => computersLoading() && computers().length === 0;
  const surfacesFor = (m: (typeof allMachines extends () => (infer T)[] ? T : never)) =>
    machineSurfaces(m, computers(), { selfMachineId: selfMachineId() }).filter(
      (s) => s.id !== "browser",
    );

  const renderMachineCard = (m: (typeof allMachines extends () => (infer T)[] ? T : never)) => {
    const self = () => isSelfMachine(m, selfMachineId());
    const headless = () => isHeadlessDesktop(m);
    const surfaces = () => (loadingFirst() ? [] : surfacesFor(m));
    const desktopSurface = () => surfaces().find((s) => s.id === "desktop");
    return (
      <View testID={`computer-machine-${m.id}`} class={`gap-0.5 ${m.online ? "" : "opacity-60"}`}>
        <View class="flex-row items-center gap-2 rounded-[10px] px-2 py-1.5">
          <MachineMark machine={m} size={20} />
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                {deviceName(m)}
              </Text>
              <If when={self()}>
                <View class="rounded-full bg-foreground/[0.08] px-1.5 py-[1px]">
                  <Text class="text-[10.5px] font-medium text-muted-foreground">本机</Text>
                </View>
              </If>
            </View>
            <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {machineOsSummary(m)}
            </Text>
          </View>
          <If when={Boolean(m.online)}>
            <View class="flex-row items-center gap-1">
              <If when={Boolean(desktopSurface()?.available && !self() && !headless())}>
                <MacButton
                  label="桌面"
                  onPress={() => {
                    const target = desktopSurface();
                    if (target?.computerId) {
                      void launchComputerScreen(target.computerId, `${deviceName(m)} · 桌面`);
                    }
                  }}
                />
              </If>
              <MacButton
                label="终端"
                onPress={() => addRightTab("terminal", { id: m.id, name: deviceName(m) })}
              />
            </View>
          </If>
          <StatusDot tone={m.online ? "running" : "neutral"} size={6} />
        </View>
        <If when={loadingFirst() && Boolean(m.online)}>
          <SkeletonRows label="正在查找桌面和浏览器" count={2} />
        </If>
        <Each of={surfaces()} key={(s) => s.computerId ?? s.id}>
          {(surface, index) => {
            const busy = () => openingScreenId() !== null && openingScreenId() === surface().computerId;
            const isLast = () => index() === surfaces().length - 1;
            const open = () => {
              const target = surface();
              if (!target.available) return;
              if (target.id === "terminal") addRightTab("terminal", { id: m.id, name: deviceName(m) });
              else if (target.computerId) void launchComputerScreen(target.computerId, `${deviceName(m)} · ${target.label}`);
            };
            return (
              <View class="flex-row items-center pl-2.5">
                <Image src={surfaceBranchUri(isLast(), 32)} style={{ width: 20, height: 32 }} />
                <Button
                  testID={surface().computerId ? `screen-${surface().computerId}` : `machine-terminal-${m.id}`}
                  disabled={!surface().available}
                  onPress={open}
                  style={{ borderCurve: "continuous" }}
                  class={`group h-[30px] flex-1 min-w-0 flex-row items-center gap-2 rounded-[9px] px-2 ${surface().available ? FILL.idle : ""}`}
                >
                  <View class="w-[15px] items-center">
                    <If when={busy()}>
                      <Spinner size={12} />
                    </If>
                    <If when={!busy()}>
                      <Icon name={surface().icon} size={16} tone="muted" />
                    </If>
                  </View>
                  <Text class={`text-[12.5px] ${surface().available ? "text-foreground" : "text-muted-foreground"}`}>
                    {surface().label}
                  </Text>
                  <Text class="flex-1 text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {surface().detail}
                  </Text>
                  <If when={surface().available}>
                    <Text class="text-[11.5px] text-muted-foreground opacity-0 group-hover:opacity-100">
                      {busy() ? "正在打开…" : "打开"}
                    </Text>
                  </If>
                </Button>
              </View>
            );
          }}
        </Each>
      </View>
    );
  };

  return (
    <TopBarScroll contentClass="grow px-3 pt-1 pb-6 gap-5">
      <If when={computersFailed()}>
        <View class="flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.04] py-1.5 pl-3 pr-1.5">
          <Text class="flex-1 text-[12px] text-muted-foreground">桌面和浏览器没有加载出来</Text>
          <MacButton label="重试" onPress={() => void loadComputers()} />
        </View>
      </If>

      <View testID="computers-app-browsers" class="gap-2">
        <View class="flex-row items-center justify-between px-2">
          <Text class="text-[12px] font-medium text-muted-foreground">当前应用浏览器</Text>
          <Text class="text-[11px] text-muted-foreground">随应用运行</Text>
        </View>
        <If when={loadingFirst()}>
          <SkeletonRows label="正在查找应用浏览器" count={1} />
        </If>
        <If when={!loadingFirst() && browsers().length === 0}>
          <View class="rounded-[12px] border-[0.5px] border-hairline bg-foreground/[0.025] px-3 py-3 gap-0.5">
            <Text class="text-[12.5px] text-foreground">暂无正在运行的应用浏览器</Text>
            <Text class="text-[11.5px] text-muted-foreground">任务打开浏览器后会显示在这里，不与执行机混列。</Text>
          </View>
        </If>
        <Each of={loadingFirst() ? [] : browsers()} key={(b) => b.id}>
          {(b) => {
            const busy = () => openingScreenId() !== null && openingScreenId() === b().id;
            const title = () => b().activity?.title?.trim() || b().activity?.url || "应用浏览器";
            const hostName = () => b().machine?.name ?? "";
            return (
              <Button
                testID={`screen-${b().id}`}
                onPress={() => void launchComputerScreen(b().id, title())}
                style={{ borderCurve: "continuous" }}
                class={`flex-row items-center gap-2.5 rounded-[12px] border-[0.5px] border-hairline bg-background px-3 py-2.5 ${FILL.idle}`}
              >
                <View class="h-7 w-7 items-center justify-center rounded-[8px] bg-foreground/[0.06]">
                  <If when={busy()}>
                    <Spinner size={13} />
                  </If>
                  <If when={!busy()}>
                    <Icon name="globe" size={16} tone="fg" />
                  </If>
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {title()}
                  </Text>
                  <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {hostName() ? `运行于 ${hostName()}` : "运行中"}
                  </Text>
                </View>
                <StatusDot tone="running" size={6} />
                <Text class="text-[12px] text-muted-foreground">{busy() ? "打开中…" : "查看"}</Text>
              </Button>
            );
          }}
        </Each>
      </View>

      <View testID="computers-machines-section" class="gap-2.5">
        <View class="flex-row items-center justify-between px-2">
          <Text class="text-[12px] font-medium text-muted-foreground">执行机</Text>
          <Text class="text-[11px] text-muted-foreground">{onlineMachines().length} 台在线</Text>
        </View>
        <If when={allMachines().length === 0}>
          <EmptyState title="还没有连接电脑" detail="在设置的「执行机」里添加一台。" />
        </If>
        <Each of={onlineMachines()} key={(m) => m.id}>
          {(m) => renderMachineCard(m())}
        </Each>
        <If when={offlineMachines().length > 0}>
          <View class="gap-1 pt-1">
            <Button
              testID="computers-offline-toggle"
              onPress={() => offlineExpanded.update((v) => !v)}
              style={{ borderCurve: "continuous" }}
              class={`h-8 flex-row items-center gap-1.5 rounded-[9px] px-2 ${FILL.idle}`}
            >
              <FoldChevron open={offlineExpanded()} />
              <Text class="text-[12px] text-muted-foreground">离线 · {offlineMachines().length}</Text>
            </Button>
            <If when={offlineExpanded()}>
              <Each of={offlineMachines()} key={(m) => m.id}>
                {(m) => renderMachineCard(m())}
              </Each>
            </If>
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
  let attempt = 0;
  const state = signal<"starting" | "live" | "ended">("starting");
  const problem = signal("");

  const teardown = () => {
    attempt += 1;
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
    const proc = spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/zsh", "-o", "no_prompt_sp", "-i"], { cwd: homedir(), stdin: "pipe" });
    child = proc;
    proc.on("stdout", (chunk) => ref.write(chunk));
    proc.on("stderr", (chunk) => ref.write(chunk));
    proc.on("exit", () => {
      if (mine !== attempt) return;
      child = null;
      ended("终端已退出");
    });
    state.set("live");
  };

  const startRemote = async (ref: TerminalRef, machineId: string, mine: number) => {
    const host = hostConfig();
    if (!host) throw new Error("还没有连接 Cairn");
    const info = await openMachinePtyToken(host, machineId, { sessionKey: `nsh-${props.tab.id}`, cols: 80, rows: 24 });
    if (mine !== attempt) return;
    const conn = await connectMachinePty(host, info, {
      onReady: () => mine === attempt && state.set("live"),
      onData: (chunk) => ref.write(chunk),
      onClose: () => {
        if (mine !== attempt) return;
        remote = null;
        ended("连接已断开");
      },
    });
    if (mine === attempt) remote = conn;
    else conn.close();
  };

  const start = async (ref: TerminalRef) => {
    teardown();
    const mine = attempt;
    state.set("starting");
    try {
      if (props.tab.machineId) await startRemote(ref, props.tab.machineId, mine);
      else startLocal(ref, mine);
    } catch (err) {
      if (mine === attempt) ended(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  cleanup(teardown);

  return (
    <View testID="terminal-pane" class="flex-1">
      <Terminal
        ref={(ref) => {
          term = ref;
          if (!child && !remote) void start(ref);
        }}
        accessibilityLabel="终端"
        cursorClass="bg-foreground"
        cursorBlink
        onData={({ data }) => {
          if (remote) remote.write(data);
          else if (child) void child.write(data);
        }}
        class="flex-1 px-4 pt-1 pb-3"
      />
      <If when={state() === "starting" && props.tab.machineId}>
        <View class="flex-row items-center gap-2" style={{ position: "absolute", top: 4, left: 16 }}>
          <Spinner size={13} />
          <Text class="text-[12px] text-muted-foreground">正在连接 {props.tab.title}…</Text>
        </View>
      </If>
      <If when={state() === "ended"}>
        <View testID="terminal-ended" class="mx-3 mb-3 flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.05] py-1.5 pl-3 pr-1.5">
          <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 2 }}>
            {problem()}
          </Text>
          <MacButton testID="terminal-restart" label={props.tab.machineId ? "重新连接" : "重新打开"} onPress={() => term && void start(term)} />
        </View>
      </If>
    </View>
  );
}

const TAB_ICON_ONLY_PX = 32;
const TAB_LABEL_MIN_PX = 88;
const TOOLBAR_ACTIONS_PX = 70;
const TRACK_CHROME_PX = 40;

type TabDrag = { kind: "right-tab"; id: string };

function tabDragOf(value: unknown): TabDrag | null {
  const v = value as Partial<TabDrag> | null;
  return v?.kind === "right-tab" && typeof v.id === "string" ? (v as TabDrag) : null;
}

function RightTabPill(props: { tab: RightPanelTab; active: boolean; iconOnly: boolean; divider: boolean; nextId: string | null }) {
  const dropEdge = signal<"before" | "after" | null>(null);
  const tabMenu = (): MenuItem[] => [
    { label: "关闭", symbol: "xmark", onSelect: () => closeRightTab(props.tab.id) },
    {
      label: "关闭其他标签页",
      disabled: rightTabs().length < 2,
      onSelect: () => {
        for (const t of rightTabs()) if (t.id !== props.tab.id) closeRightTab(t.id);
      },
    },
  ];
  return (
    <View
      testID={`right-pill-${props.tab.kind}`}
      role="tab"
      accessibilityState={{ selected: props.active }}
      dragValue={{ kind: "right-tab", id: props.tab.id } satisfies TabDrag}
      dragPreview={
        <View class="h-7 flex-row items-center gap-1.5 rounded-full bg-toolbar-tab px-3">
          <Icon name={tabIconName(props.tab.kind)} size={16} tone="fg" />
          <Text class="text-[13px] font-medium text-foreground">{props.tab.title}</Text>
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
      } ${props.active ? surfaceShellClass("thumb") : FILL.idle}`}
      style={props.active ? SURFACE_PRESETS.thumb : undefined}
    >
      <Button
        accessibilityLabel={props.tab.title}
        onPress={() => activateRightTab(props.tab.id)}
        class="h-7 min-w-0 flex-1 flex-row items-center justify-center gap-1.5 px-6"
      >
        <Icon name={tabIconName(props.tab.kind)} size={16} tone={props.active ? "fg" : "muted"} />
        <If when={!props.iconOnly}>
          <Text
            class={`min-w-0 shrink text-[13px] font-medium ${props.active ? "text-foreground" : "text-muted-foreground"}`}
            style={{ numberOfLines: 1 }}
          >
            {props.tab.title}
          </Text>
        </If>
      </Button>
      <If when={!props.iconOnly}>
        <Button
          testID={`right-close-tab-${props.tab.id}`}
          accessibilityLabel={`关闭 ${props.tab.title}`}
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

export function RightToolbar(props: { width: number }) {
  const tabSpace = () => props.width - 20 - TOOLBAR_ACTIONS_PX - TRACK_CHROME_PX;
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

  return (
    <>
      <If when={rightSlide.mounted()}>
        <View
          testID="right-tab-track"
          style={{
            pointerEvents: rightOpen() ? "auto" : "none",
            ...SURFACE_PRESETS.track,
            position: "absolute",
            top: 8,
            right: 10 + TOOLBAR_ACTIONS_PX,
            width: props.width - 20 - TOOLBAR_ACTIONS_PX,
            opacity: rightSlide.fade(),
            ...rightSlide.panel(props.width),
          }}
          class={`h-9 flex-row items-center gap-0.5 px-1 ${surfaceShellClass("track")}`}
        >
          <View class={`min-w-0 flex-1 flex-row items-center gap-0.5 ${dimmedBehind()}`}>
            <Each of={visibleTabs()} key={(t) => t.id}>
              {(tab, index) => {
                const isActive = () => activeRightTabId() === tab().id;
                const following = () => visibleTabs()[index() + 1];
                return (
                  <RightTabPill
                    tab={tab()}
                    active={isActive()}
                    iconOnly={compact() && !isActive()}
                    divider={!isActive() && Boolean(following()) && following()?.id !== activeRightTabId()}
                    nextId={nextIdOf(tab().id)}
                  />
                );
              }}
            </Each>
          </View>
          <If when={overflow()}>
            <NativePressButton
              testID="right-tab-list"
              accessibilityLabel="所有标签页"
              onPress={() =>
                openNativeMenu(
                  rightTabs().map((t) => ({
                    label: t.title,
                    checked: t.id === activeRightTabId(),
                    onSelect: () => activateRightTab(t.id),
                  })),
                )
              }
              class="h-7 w-7 shrink-0 items-center justify-center rounded-full"
            >
              <Icon name="chevron-down" size={16} tone="fg" />
            </NativePressButton>
          </If>
          <View class={dimmedBehind()}>
            <NewTabMenu />
          </View>
        </View>
      </If>
      <View testID="right-toolbar" style={{ position: "absolute", top: 8, right: 10 }}>
        <GlassPillGroup>
          <If when={rightOpen()}>
            <GlassIconButton
              testID="right-expand-btn"
              icon={rightExpanded() ? "minimize" : "maximize"}
              accessibilityLabel={rightExpanded() ? "还原右侧面板" : "放大右侧面板"}
              onPress={() => toggleRightExpanded()}
            />
          </If>
          <PanelToggleButton
            side="right"
            shown={rightSlide.shown}
            testID={rightOpen() ? "right-close-btn" : "right-toggle-btn"}
            accessibilityLabel={rightOpen() ? "收起右侧面板" : "展开右侧面板"}
            onPress={toggleRightPanel}
          />
        </GlassPillGroup>
      </View>
    </>
  );
}

export function RightPanel() {
  const activeTab = () => activeRightTabObj();
  const kindIs = (kind: RightPanelTabKind) => activeTab()?.kind === kind;
  const terminals = () => rightTabs().filter((t) => t.kind === "terminal");
  return (
    <View
      testID="right-panel"
      class={`flex-1 border-l-[0.5px] border-border ${rightSlide.leaving() ? "" : "bg-panel"}`}
    >
      <TopBar />
      <View class="flex-1" style={{ opacity: rightSlide.leaving() ? 0 : 1 }}>
        <If when={kindIs("new-tab")}>
          <NewTabPage />
        </If>
        <If when={kindIs("tasks")}>
          <TasksTab />
        </If>
        <If when={kindIs("outputs")}>
          <OutputsTab />
        </If>
        <Each of={kindIs("output-preview") ? [activeTab()!] : []} key={(t) => t.id}>
          {(tab) => <OutputPreviewTab tab={tab()} />}
        </Each>
        <If when={kindIs("computers")}>
          <ComputersTab />
        </If>
        <Each of={kindIs("computer-live") ? [activeTab()!] : []} key={(t) => t.id}>
          {(tab) => <ComputerLiveTab tab={tab()} />}
        </Each>
        <Each of={terminals()} key={(t) => t.id}>
          {(tab) => (
            <View class="flex-1" style={{ display: activeRightTabId() === tab().id ? "flex" : "none" }}>
              <TerminalTab tab={tab()} />
            </View>
          )}
        </Each>
        <If when={kindIs("memory")}>
          <MemoryPanel />
        </If>
      </View>
    </View>
  );
}
