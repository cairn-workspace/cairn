import { homedir } from "os";
import { spawn, type ChildProcess } from "process";
import { cleanup, Clipboard, openUrl, Scroll, signal, Text, View, WebView, type ViewRef } from "nsh";
import { AlertDialog, Button, Input, Terminal, TitleBar, type TerminalRef } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { connectMachinePty, openMachinePtyToken } from "../api/cairn-client";
import type { CairnMemory, RightPanelTab, RightPanelTabKind, RightTabId } from "../api/types";
import { buildComputerViewerHtml } from "../lib/computer-viewer-html";
import { OUTPUT_TYPE_NAMES, type OutputType } from "../lib/outputs";
import { machineSurfaces, orderMachines } from "../lib/machine-surfaces";
import { OUTPUT_PREVIEW_BRIDGE, outputPreviewDocument, outputPreviewLinkFromMessage } from "../lib/output-preview";
import { deviceName, formatRelativeAge, machineActivity, phaseTone, todoSummarySubtitle } from "../lib/format";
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
  loadMemories,
  memories,
  memoriesError,
  memoriesLoading,
  moveRightTab,
  openingScreenId,
  openNativeMenu,
  removeMemory,
  rightExpanded,
  rightOpen,
  rightTabs,
  runTodoAction,
  saveMemoryEdit,
  selectView,
  setRightTab,
  showToast,
  tasksBySection,
  toggleComputerControl,
  toggleRightExpanded,
  toggleRightPanel,
} from "../store/app-store";
import { OutputCard } from "./MessageAttachments";
import { Icon, machineIconName } from "../ui/icons";
import { SkeletonRows, Spinner } from "../ui/loading";
import { OptionDetail, OptionHeading, OptionRow } from "../ui/option-row";
import {
  BranchLineRow,
  GlassCircleButton,
  GlassIconButton,
  GlassPillGroup,
  KeyCap,
  MacButton,
  NativePopover,
  NativePressButton,
  StatusDot,
} from "../ui/primitives";
import { EmptyState, SearchField } from "../ui/search-field";
import { FILL, OPTION_ROW, SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";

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
          <Icon name="plus" size={15} tone="fg" strokeWidth={2.1} />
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
    <Scroll class="flex-1" contentClass="px-3 pt-1 pb-6 gap-3 min-h-full">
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
                <Icon name={isFolded() ? "chevron-right" : "chevron-down"} size={13} tone="muted" />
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
                        title={t().title}
                        subtitle={todoSummarySubtitle(t())}
                        tone={phaseTone(t().phase)}
                        runtime={t().execution?.runtime}
                        onPress={() =>
                          selectView({ kind: "worker", todoId: t().id, projectId: t().projectId })
                        }
                        onContextMenu={(e) =>
                          openNativeMenu(
                            [
                              {
                                label: "打开任务详情",
                                symbol: "arrow.up.right.square",
                                onSelect: () =>
                                  selectView({
                                    kind: "worker",
                                    todoId: t().id,
                                    projectId: t().projectId,
                                  }),
                              },
                              {
                                label: "停止并完成",
                                symbol: "checkmark.circle",
                                onSelect: () => void runTodoAction(t().id, "stop-and-done"),
                              },
                              {
                                label: "归档任务",
                                symbol: "archivebox",
                                onSelect: () => void runTodoAction(t().id, "archive"),
                              },
                              { type: "separator" },
                              {
                                label: "复制任务标题",
                                symbol: "doc.on.doc",
                                onSelect: () => {
                                  void Clipboard.writeText(t().title);
                                  showToast("已复制任务标题");
                                },
                              },
                              {
                                label: "复制任务 ID",
                                symbol: "number",
                                onSelect: () => {
                                  void Clipboard.writeText(t().id);
                                  showToast("已复制任务 ID");
                                },
                              },
                              { type: "separator" },
                              {
                                label: "删除任务…",
                                symbol: "trash",
                                destructive: true,
                                onSelect: () => {
                                  void AlertDialog.show({
                                    title: "删除任务",
                                    description: `确定永久删除「${t().title}」吗？`,
                                    actions: [
                                      { id: "cancel", label: "取消", role: "cancel" },
                                      { id: "delete", label: "删除", role: "destructive" },
                                    ],
                                  }).then((res) => {
                                    if (res.action === "delete") void runTodoAction(t().id, "delete");
                                  });
                                },
                              },
                            ],
                            e.pagePosition,
                          )
                        }
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </Scroll>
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
    <Scroll class="flex-1" contentClass="px-3 pt-1 pb-6 gap-3 min-h-full">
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
          <Icon name="chevron-down" size={12} tone="muted" />
        </NativePressButton>
      </If>
      <If when={artifactStatus() === "loading" && empty()}>
        <SkeletonRows label="正在加载成果" />
      </If>
      <If when={artifactStatus() === "failed"}>
        <EmptyState title="网页没有加载出来" action={{ label: "重试", onPress: () => void loadArtifactsForActiveView() }} />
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
    </Scroll>
  );
}

function OutputPreviewTab(props: { tab: RightPanelTab }) {
  const loaded = signal(false);
  return (
    <If when={props.tab.outputItem}>
      {(art) => (
        <View testID="outputs-webview-container" class="flex-1">
          <WebView
            testID="sandbox-webview"
            html={outputPreviewDocument(art().html)}
            allowNavigation={[]}
            incognito
            injectedJavaScriptBeforeContentLoaded={OUTPUT_PREVIEW_BRIDGE}
            onLoad={() => loaded.set(true)}
            onMessage={(e) => {
              const url = outputPreviewLinkFromMessage(e.data);
              if (url) void openUrl(url).catch(() => showToast("无法打开链接"));
            }}
            class="flex-1"
          />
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

function ComputerLiveTab(props: { tab: RightPanelTab }) {
  const cid = () => props.tab.computerId ?? "";
  const session = () => computerScreenSessions()[cid()];
  const switching = signal(false);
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
  const toggle = async () => {
    if (switching()) return;
    switching.set(true);
    await toggleComputerControl(cid());
    switching.set(false);
  };

  return (
    <If when={session()}>
      {(s) => (
        <View testID="computer-live-container" class="flex-1">
          <View class="h-9 flex-row items-center gap-2 pl-4 pr-3">
            <If when={switching()}>
              <Spinner size={12} />
            </If>
            <If when={!switching()}>
              <StatusDot tone={s().interactive ? "running" : "neutral"} size={6} />
            </If>
            <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {s().interactive ? "你在操作这台电脑" : "只看，不会影响它"}
            </Text>
            <MacButton
              testID="computer-live-control"
              size="sm"
              label={s().interactive ? "交还" : "接管"}
              disabled={switching()}
              onPress={() => void toggle()}
            />
          </View>
          <WebView testID="computer-live-webview" html={viewerHtml()} class="flex-1" />
        </View>
      )}
    </If>
  );
}

function ComputersTab() {
  const machines = () => orderMachines(bootstrapData()?.machines ?? []);
  const loadingFirst = () => computersLoading() && computers().length === 0;
  return (
    <Scroll class="flex-1" contentClass="px-3 pt-1 pb-6 gap-4 min-h-full">
      <If when={machines().length === 0}>
        <EmptyState title="还没有连接电脑" detail="在设置的「执行机」里添加一台。" />
      </If>
      <If when={computersFailed()}>
        <View class="flex-row items-center gap-2 rounded-[12px] bg-foreground/[0.04] py-1.5 pl-3 pr-1.5">
          <Text class="flex-1 text-[12px] text-muted-foreground">桌面和浏览器没有加载出来</Text>
          <MacButton size="sm" label="重试" onPress={() => void loadComputers()} />
        </View>
      </If>
      <Each of={machines()} key={(m) => m.id}>
        {(m) => (
          <View testID={`computer-machine-${m().id}`} class={`gap-0.5 ${m().online ? "" : "opacity-60"}`}>
            <View class="flex-row items-center gap-2.5 px-2 pb-1 pt-1.5">
              <Icon name={machineIconName(m())} size={17} tone="fg" />
              <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                {deviceName(m())}
              </Text>
              <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {machineActivity(m())}
              </Text>
              <StatusDot tone={m().online ? "running" : "neutral"} size={6} />
            </View>
            <If when={loadingFirst() && m().online}>
              <SkeletonRows label="正在查找桌面和浏览器" count={2} />
            </If>
            <Each of={loadingFirst() ? [] : machineSurfaces(m(), computers())} key={(s) => s.computerId ?? s.id}>
              {(surface) => {
                const busy = () => openingScreenId() !== null && openingScreenId() === surface().computerId;
                const open = () => {
                  const target = surface();
                  if (!target.available) return;
                  if (target.id === "terminal") addRightTab("terminal", { id: m().id, name: deviceName(m()) });
                  else if (target.computerId) void launchComputerScreen(target.computerId, `${deviceName(m())} · ${target.label}`);
                };
                return (
                  <Button
                    testID={surface().computerId ? `screen-${surface().computerId}` : `machine-terminal-${m().id}`}
                    disabled={!surface().available}
                    onPress={open}
                    style={{ borderCurve: "continuous" }}
                    class={`group h-9 flex-row items-center gap-2.5 rounded-[10px] px-2 ${surface().available ? FILL.idle : ""}`}
                  >
                    <View class="w-[17px] items-center">
                      <If when={busy()}>
                        <Spinner size={14} />
                      </If>
                      <If when={!busy()}>
                        <Icon name={surface().icon} size={15} tone="muted" />
                      </If>
                    </View>
                    <Text class={`text-[13px] ${surface().available ? "text-foreground" : "text-muted-foreground"}`}>{surface().label}</Text>
                    <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {surface().detail}
                    </Text>
                    <If when={surface().available}>
                      <Text class="text-[12px] text-muted-foreground opacity-0 group-hover:opacity-100">{busy() ? "正在打开…" : "打开"}</Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        )}
      </Each>
    </Scroll>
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
          <MacButton testID="terminal-restart" size="sm" label={props.tab.machineId ? "重新连接" : "重新打开"} onPress={() => term && void start(term)} />
        </View>
      </If>
    </View>
  );
}

function MemoryEditor(props: { memory: CairnMemory; onDone: () => void }) {
  const draft = signal(props.memory.content ?? props.memory.body ?? "");
  const saving = signal(false);
  const save = async () => {
    saving.set(true);
    const ok = await saveMemoryEdit(props.memory.id, draft(), props.memory.title ?? undefined);
    saving.set(false);
    if (ok) props.onDone();
  };
  return (
    <View class="gap-2 px-2 pb-2.5">
      <Input
        testID="memory-editor"
        autoFocus
        value={draft()}
        onChange={(e) => draft.set(e.value)}
        multiline
        class="min-h-[96px] max-h-[280px] rounded-[10px] border-[0.5px] border-field-border bg-field p-2.5 text-[13px] text-foreground leading-[19px]"
      />
      <View class="flex-row items-center gap-1.5">
        <MacButton
          size="sm"
          label="删除"
          variant="subtle"
          onPress={() => void removeMemory(props.memory.id).then((ok) => ok && props.onDone())}
        />
        <View class="flex-1" />
        <MacButton size="sm" label="取消" onPress={props.onDone} />
        <MacButton size="sm" variant="primary" label={saving() ? "保存中…" : "保存"} disabled={saving()} onPress={() => void save()} />
      </View>
    </View>
  );
}

function MemoryTab() {
  const editingId = signal<string | null>(null);
  const query = signal("");
  const scope = (id?: string | null) => (id ? (bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "项目") : "全局");
  const matches = () => {
    const wanted = query().trim().toLowerCase();
    return memories().filter(
      (m) => m.id === editingId() || [scope(m.projectId), m.title, m.name, m.path, m.content, m.body].join(" ").toLowerCase().includes(wanted),
    );
  };
  const groups = () => {
    const byScope = new Map<string, CairnMemory[]>();
    for (const m of matches()) byScope.set(scope(m.projectId), [...(byScope.get(scope(m.projectId)) ?? []), m]);
    return [...byScope].map(([name, items]) => ({ name, items })).sort((a, b) => Number(b.name === "全局") - Number(a.name === "全局"));
  };
  const loadingFirst = () => memoriesLoading() && memories().length === 0;

  return (
    <View class="flex-1">
      <View class="px-3 pb-2 pt-1">
        <SearchField testID="memory-search" value={query()} onChange={(v) => query.set(v)} placeholder="搜索记忆" />
      </View>
      <Scroll class="flex-1" contentClass="px-3 pb-6 min-h-full">
        <If when={loadingFirst()}>
          <SkeletonRows label="正在加载记忆" icon={false} count={5} />
        </If>
        <If when={memoriesError()}>
          <EmptyState title="记忆没有加载出来" detail={memoriesError() ?? undefined} action={{ label: "重试", onPress: () => void loadMemories() }} />
        </If>
        <If when={!memoriesLoading() && !memoriesError() && memories().length === 0}>
          <EmptyState title="还没有记忆" detail="Cairn 记住的偏好和约定会出现在这里。" />
        </If>
        <If when={memories().length > 0 && matches().length === 0}>
          <EmptyState title="没有匹配的记忆" />
        </If>
        <Each of={groups()} key={(g) => g.name}>
          {(group) => (
            <View>
              <OptionHeading label={group().name} />
              <Each of={group().items} key={(m) => m.id}>
                {(m) => {
                  const editing = () => editingId() === m().id;
                  const title = () => m().title ?? m().name ?? m().path ?? m().id;
                  return (
                    <View class={editing() ? "my-1 rounded-[12px] bg-foreground/[0.04]" : ""}>
                      <Button
                        testID={`memory-row-${m().id}`}
                        onPress={() => editingId.set(editing() ? null : m().id)}
                        style={{ borderCurve: "continuous" }}
                        class={`gap-0.5 rounded-[10px] px-2 py-2 ${editing() ? "" : FILL.idle}`}
                      >
                        <View class="flex-row items-center gap-2">
                          <Text class="flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                            {title()}
                          </Text>
                          <If when={m().layer === "core"}>
                            <OptionDetail text="自动注入" />
                          </If>
                          <OptionDetail text={formatRelativeAge(m().updatedAt)} />
                        </View>
                        <If when={!editing() && Boolean(m().content ?? m().body)}>
                          <Text class="text-[12px] text-muted-foreground leading-[17px]" style={{ numberOfLines: 1 }}>
                            {(m().content ?? m().body ?? "").replace(/\s+/g, " ")}
                          </Text>
                        </If>
                      </Button>
                      <If when={editing()}>
                        <MemoryEditor memory={m()} onDone={() => editingId.set(null)} />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

const TAB_ICON_ONLY_PX = 32;
const TAB_LABEL_MIN_PX = 88;
const TOOLBAR_ACTIONS_PX = 78;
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
          <Icon name={tabIconName(props.tab.kind)} size={14} tone="fg" />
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
        <Icon name={tabIconName(props.tab.kind)} size={14} tone={props.active ? "fg" : "muted"} />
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
          class="h-[18px] w-[18px] items-center justify-center rounded-full opacity-0 group-hover:opacity-100 hover:bg-foreground/[0.1] active:bg-foreground/[0.16]"
        >
          <Icon name="close" size={10} tone="muted" strokeWidth={2.4} />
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
    <View
      testID="right-toolbar"
      style={{ position: "absolute", top: 8, right: 10, width: rightOpen() ? props.width - 20 : 36 }}
      class="h-9 flex-row items-center justify-end gap-1.5"
    >
      <If when={rightOpen()}>
        <View
          testID="right-tab-track"
          style={SURFACE_PRESETS.track}
          class={`h-9 min-w-0 flex-1 flex-row items-center gap-0.5 px-1 ${surfaceShellClass("track")}`}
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
              <Icon name="chevron-down" size={14} tone="fg" strokeWidth={2.1} />
            </NativePressButton>
          </If>
          <NewTabMenu />
        </View>
        <GlassPillGroup class="shrink-0">
          <GlassIconButton
            testID="right-expand-btn"
            icon={rightExpanded() ? "minimize" : "maximize"}
            accessibilityLabel={rightExpanded() ? "还原右侧面板" : "放大右侧面板"}
            onPress={() => toggleRightExpanded()}
          />
          <GlassIconButton
            testID="right-close-btn"
            icon="panel-right"
            accessibilityLabel="收起右侧面板"
            onPress={toggleRightPanel}
          />
        </GlassPillGroup>
      </If>
      <If when={!rightOpen()}>
        <GlassCircleButton
          size={36}
          testID="right-toggle-btn"
          icon="panel-right"
          accessibilityLabel="展开右侧面板"
          onPress={toggleRightPanel}
        />
      </If>
    </View>
  );
}

export function RightPanel(props: { onWidth: (width: number) => void }) {
  const activeTab = () => activeRightTabObj();
  const kindIs = (kind: RightPanelTabKind) => activeTab()?.kind === kind;
  const terminals = () => rightTabs().filter((t) => t.kind === "terminal");
  return (
    <View
      testID="right-panel"
      class="flex-1 bg-panel border-l-[0.5px] border-border"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) props.onWidth(e.bounds.size.width);
      }}
    >
      <TitleBar class="h-[52px] w-full" />
      <View class="flex-1">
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
          <MemoryTab />
        </If>
      </View>
    </View>
  );
}
