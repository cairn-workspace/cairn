import { homedir } from "os";
import { spawn, type ChildProcess } from "process";
import {
  Easing,
  cleanup,
  Clipboard,
  createMotion,
  effect,
  platform,
  openUrl,
  Scroll,
  signal,
  View,
  WebView,
  Text,
  type ViewRef,
} from "nsh";
import { AlertDialog, Button, Input, Popover, Terminal, TitleBar, type TerminalRef } from "nsh/base";
import { connectMachinePty, openMachinePtyToken } from "../api/cairn-client";
import type { RightPanelTab, RightPanelTabKind, RightTabId } from "../api/types";
import { buildComputerViewerHtml } from "../lib/computer-viewer-html";
import { OUTPUT_PREVIEW_BRIDGE, outputPreviewDocument, outputPreviewLinkFromMessage } from "../lib/output-preview";
import {
  deviceName,
  formatRelativeAge,
  machineActivity,
  phaseTone,
  todoSummarySubtitle,
} from "../lib/format";
import {
  RIGHT_TAB_LABELS,
  activeView,
  activateRightTab,
  activeRightTabId,
  activeRightTabObj,
  artifacts,
  bootstrapData,
  closeRightTab,
  computers,
  computerScreenSessions,
  computersLoading,
  computersFailed,
  currentMachine,
  hostConfig,
  launchComputerScreen,
  loadArtifactsForActiveView,
  loadComputers,
  loadMemories,
  memories,
  memoriesError,
  memoriesLoading,
  openNativeMenu,
  openArtifact,
  appZoom,
  animateLayout,
  removeMemory,
  rightExpanded,
  rightOpen,
  rightTabs,
  runTodoAction,
  saveMemoryEdit,
  selectedMachineId,
  selectView,
  setRightTab,
  showToast,
  tasksBySection,
  toggleComputerControl,
  toggleRightExpanded,
  toggleRightPanel,
  artifactStatus,
} from "../store/app-store";
import type { MenuItem } from "nsh/desktop";
import { Icon, machineIconName } from "../ui/icons";
import {
  BranchLineRow,
  NativeMenuButton,
  popupMenuAt,
  GlassCircleButton,
  glassTrackStyle,
  GlassIconButton,
  GlassPillGroup,
  KeyCap,
  MacButton,
  StatusDot,
} from "../ui/primitives";

const isMac = platform.os === "macos";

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
    case "output-preview":
      return "box";
    case "computers":
    case "computer-live":
      return "monitor";
    case "terminal":
      return "terminal";
    case "memory":
      return "sparkles";
  }
}

const TAB_SYMBOLS: Record<RightTabId, string> = {
  tasks: "square.stack.3d.up",
  outputs: "shippingbox",
  computers: "display",
  terminal: "terminal",
  memory: "sparkles",
};

const TAB_SHORTCUTS: Record<RightTabId, string> = {
  tasks: "alt+shift+mod+t",
  outputs: "alt+shift+mod+o",
  computers: "alt+shift+mod+c",
  terminal: "ctrl+shift+`",
  memory: "alt+shift+mod+m",
};

const rightTabMenuItems = (): MenuItem[] =>
  RIGHT_TAB_DEFS.map((t) => ({
    label: t.label,
    symbol: TAB_SYMBOLS[t.id],
    shortcut: TAB_SHORTCUTS[t.id],
    onSelect: () => setRightTab(t.id),
  }));

let newTabButton: ViewRef | undefined;

export function openRightTabPicker() {
  if (!rightOpen()) {
    animateLayout();
    rightOpen.set(true);
  }
  setTimeout(() => void popupMenuAt(newTabButton, rightTabMenuItems(), { zoom: appZoom() }), 0);
}

function TasksTab() {
  const foldedSections = signal<Record<string, boolean>>({ resolved: true });
  const sections = () => tasksBySection();

  return (
    <Scroll class="flex-1" contentClass="p-3 gap-2.5">
      <If when={sections().length === 0}>
        <View class="p-4 rounded-xl border border-hairline bg-card/80">
          <Text class="text-[13px] text-muted-foreground">暂无活跃任务。</Text>
        </View>
      </If>
      <Each of={sections()} key={(s) => s.id}>
        {(sec) => {
          const isFolded = () => Boolean(foldedSections()[sec().id]);
          const shownItems = () => sec().items;
          return (
            <View class="gap-1 border-b border-hairline pb-2">
              <Button
                testID={`tasks-section-${sec().id}`}
                onPress={() =>
                  foldedSections.update((prev) => ({ ...prev, [sec().id]: !prev[sec().id] }))
                }
                class="h-7 flex-row items-center gap-1.5 rounded-lg px-1.5 hover:bg-sidebar-accent/45 transition-colors"
              >
                <Icon name={isFolded() ? "chevron-right" : "chevron-down"} size={14} tone="muted" />
                <StatusDot tone={sec().tone} size={6} />
                <Text class="text-[13px] font-semibold text-foreground">{sec().label}</Text>
                <Text class="text-[12px] text-muted-foreground">{sec().items.length}</Text>
              </Button>
              <If when={!isFolded()}>
                <View class="gap-0 pl-1">
                  <Each of={shownItems()} key={(t) => t.id}>
                    {(t, idx) => (
                      <BranchLineRow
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

function OutputsTab() {
  return (
    <Scroll class="flex-1" contentClass="p-3 gap-3">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-[13px] font-semibold text-foreground">网页成果</Text>
        <GlassIconButton
          icon="refresh"
          accessibilityLabel="刷新成果"
          onPress={() => void loadArtifactsForActiveView()}
        />
      </View>
      <View class="gap-1">
        <If when={artifactStatus() !== "ready" || !artifacts().length}>
          <Text class="p-3 text-[13px] text-muted-foreground">
            {artifactStatus() === "loading"
              ? "正在加载…"
              : artifactStatus() === "failed"
                ? "加载失败，请刷新重试"
                : "当前会话暂无网页成果"}
          </Text>
        </If>
        <Each of={artifacts()} key={(a) => a.id}>
          {(art) => (
            <Button
              testID={`artifact-${art().id}`}
              onPress={() => void openArtifact(art())}
              class="flex-row items-center gap-2.5 rounded-lg px-2 py-2 hover:bg-muted transition-colors"
            >
              <View class="h-8 w-8 rounded-lg bg-muted items-center justify-center shrink-0">
                <Icon name="code" size={16} tone="muted" />
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {art().fileName}
                </Text>
                <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  版本 {art().seq}
                </Text>
              </View>
            </Button>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

function OutputPreviewTab(props: { tab: RightPanelTab }) {
  const item = () => props.tab.outputItem;
  return (
    <If when={item()}>
      {(art) => (
        <View testID="outputs-webview-container" class="flex-1">
          <View class="h-9 px-3 border-b border-hairline bg-card/70 flex-row items-center justify-between gap-2">
            <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {art().subtitle || art().title}
            </Text>
            <Text class="text-[12px] text-muted-foreground">离线预览</Text>
            <GlassIconButton
              testID="close-output-preview-btn"
              icon="close"
              accessibilityLabel="关闭预览标签"
              onPress={() => closeRightTab(props.tab.id)}
            />
          </View>
          <WebView
            testID="sandbox-webview"
            html={outputPreviewDocument(art().html)}
            allowNavigation={[]}
            incognito
            injectedJavaScriptBeforeContentLoaded={OUTPUT_PREVIEW_BRIDGE}
            onMessage={(e) => {
              const url = outputPreviewLinkFromMessage(e.data);
              if (url) void openUrl(url).catch(() => showToast("无法打开链接"));
            }}
            class="flex-1"
          />
        </View>
      )}
    </If>
  );
}

function ComputerLiveTab(props: { tab: RightPanelTab }) {
  const cid = () => props.tab.computerId ?? "";
  const session = () => computerScreenSessions()[cid()];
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

  return (
    <If when={session()}>
      {(s) => (
        <View testID="computer-live-container" class="flex-1">
          <View class="h-9 px-3 border-b border-hairline bg-card/75 flex-row items-center justify-between gap-2">
            <Text class="flex-1 text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {s().title}
            </Text>
            <MacButton
              size="sm"
              label={s().interactive ? "释放控制" : "接管控制"}
              variant={s().interactive ? "primary" : "default"}
              onPress={() => void toggleComputerControl(cid())}
            />
            <GlassIconButton
              icon="close"
              accessibilityLabel="关闭远程画面"
              onPress={() => closeRightTab(props.tab.id)}
            />
          </View>
          <WebView testID="computer-live-webview" html={viewerHtml()} class="flex-1" />
        </View>
      )}
    </If>
  );
}

function ComputersTab() {
  const machines = () => bootstrapData()?.machines ?? [];
  const active = () => currentMachine();
  const remoteComputers = () => computers().filter((c) => c.machine?.id === active()?.id);
  const states: Record<string, string> = {
    running: "运行中",
    starting: "启动中",
    failed: "启动失败",
    stopped: "已停止",
  };
  const kinds: Record<string, string> = {
    browser: "浏览器",
    desktop: "桌面",
    orb: "虚拟机",
    machine: "执行机",
  };

  return (
    <Scroll class="flex-1" contentClass="p-3 gap-3">
      <View class="gap-2">
        <Text class="px-2 text-[12px] text-muted-foreground">当前设备 · {machines().length}</Text>
        <If when={!machines().length}>
          <Text class="px-2 text-[13px] text-foreground">暂无执行机</Text>
        </If>
        <Each of={machines()} key={(m) => m.id}>
          {(m) => (
            <Button
              onPress={() => {
                selectedMachineId.set(m().id);
                showToast(`已选中设备：${deviceName(m())}`);
              }}
              class={`flex-row items-center gap-2.5 rounded-lg px-2.5 py-2 ${
                active()?.id === m().id ? "bg-sidebar-accent" : "hover:bg-muted"
              }`}
            >
              <Icon name={machineIconName(m())} size={17} tone="fg" />
              <View class="flex-1 min-w-0">
                <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {deviceName(m())}
                </Text>
                <Text class="text-[12px] text-muted-foreground">{machineActivity(m())}</Text>
              </View>
              <If when={active()?.id === m().id}>
                <Icon name="check" size={17} tone="accent" />
              </If>
              <StatusDot tone={m().online ? "running" : "neutral"} size={7} />
            </Button>
          )}
        </Each>
      </View>

      <View class="gap-2">
        <View class="flex-row items-center gap-2 px-2 border-t border-hairline pt-3">
          <Text class="flex-1 text-[12px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
            {deviceName(active() ?? undefined)} · 远程会话
          </Text>
          <GlassIconButton
            icon="refresh"
            accessibilityLabel="刷新会话"
            onPress={() => void loadComputers()}
          />
        </View>
        <If when={computersLoading()}>
          <Text class="px-2 text-[13px] text-muted-foreground">正在查找远程会话…</Text>
        </If>
        <If when={computersFailed()}>
          <Text class="px-2 text-[13px] text-status-error">加载失败，请刷新重试</Text>
        </If>
        <If when={!computersLoading() && !computersFailed() && !remoteComputers().length}>
          <View class="items-center gap-2 rounded-xl border border-hairline bg-card p-5">
            <Icon name="monitor" size={26} />
            <Text class="text-[13px] font-medium text-foreground">暂无远程会话</Text>
            <Text class="text-[12px] text-muted-foreground">打开桌面或浏览器后，会显示在这里。</Text>
          </View>
        </If>
        <Each of={remoteComputers()} key={(c) => c.id}>
          {(c) => (
            <View class="flex-row items-center gap-3 px-3 py-3 bg-card border border-hairline rounded-xl">
              <Icon name={c().kind === "browser" ? "globe" : "monitor"} size={18} tone="fg" />
              <View class="flex-1 min-w-0 gap-1">
                <Text class="text-[13px] font-medium text-foreground">{kinds[c().kind] ?? c().kind}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {active()?.online && c().machine?.online !== false
                    ? (states[c().state ?? ""] ?? "状态未知")
                    : "离线"}
                </Text>
              </View>
              <If when={active()?.online && c().machine?.online !== false && c().state === "running"}>
                <MacButton
                  testID={`screen-${c().id}`}
                  size="sm"
                  label="打开画面"
                  onPress={() =>
                    void launchComputerScreen(
                      c().id,
                      deviceName(active() ?? undefined) + " · " + (kinds[c().kind] ?? c().kind),
                    )
                  }
                />
              </If>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

function TerminalTab(props: { tabId: string }) {
  let term: TerminalRef | undefined;
  let child: ChildProcess | null = null;
  let remotePty: {
    write: (d: string) => void;
    resize: (c: number, r: number) => void;
    close: () => void;
  } | null = null;
  const targetId = signal<"local" | string>("local");
  const statusText = signal("本机 zsh");

  const teardown = () => {
    if (child) {
      try {
        child.kill();
      } catch {
      }
      child = null;
    }
    if (remotePty) {
      try {
        remotePty.close();
      } catch {
      }
      remotePty = null;
    }
  };

  const startLocalShell = (ref: TerminalRef) => {
    teardown();
    statusText.set("本机 zsh");
    try {
      const cwd = homedir();
      const proc = spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/zsh", "-i"], {
        cwd,
        stdin: "pipe",
      });
      child = proc;
      proc.on("stdout", (chunk) => ref.write(chunk));
      proc.on("stderr", (chunk) => ref.write(chunk));
      proc.on("exit", (res) => {
        ref.write(`\r\n[local shell exited code=${res.code ?? "null"}]\r\n`);
        child = null;
      });
    } catch (err) {
      ref.write(
        `\x1b[33m[本机 zsh 不可用: ${err instanceof Error ? err.message : String(err)}]\x1b[0m\r\n`,
      );
    }
  };

  const startRemoteShell = async (ref: TerminalRef, machineId: string) => {
    teardown();
    const host = hostConfig();
    const machine = (bootstrapData()?.machines ?? []).find((m) => m.id === machineId);
    const label = machine ? deviceName(machine) : machineId;
    if (!host) {
      ref.write("\x1b[31m[未连接服务端，回退至本机 zsh]\x1b[0m\r\n");
      startLocalShell(ref);
      return;
    }
    statusText.set(`连接 ${label}…`);
    ref.write(`\r\n\x1b[90m[正在通过 /api/machines/${machineId}/pty-token 连接 ${label}…]\x1b[0m\r\n`);
    try {
      const ptyInfo = await openMachinePtyToken(host, machineId, {
        sessionKey: `nsh-${props.tabId}`,
        cols: 80,
        rows: 24,
      });
      const conn = await connectMachinePty(host, ptyInfo, {
        onReady: () => {
          statusText.set(label);
        },
        onData: (chunk) => ref.write(chunk),
        onClose: (info) => {
          ref.write(`\r\n\x1b[33m[远端终端已断开: ${info}]\x1b[0m\r\n`);
          remotePty = null;
          statusText.set("已断开");
        },
      });
      remotePty = conn;
    } catch (err) {
      ref.write(
        `\r\n\x1b[31m[远端终端连接失败: ${err instanceof Error ? err.message : String(err)}]\x1b[0m\r\n`,
      );
      statusText.set("连接失败");
    }
  };

  const openTargetMenu = () => {
    const machines = (bootstrapData()?.machines ?? []).filter((m) => m.online);
    openNativeMenu([
      {
        label: "本机 zsh",
        symbol: "terminal",
        checked: targetId() === "local",
        onSelect: () => {
          targetId.set("local");
          if (term) startLocalShell(term);
        },
      },
      machines.length > 0 ? { type: "separator" as const } : false,
      ...machines.map((m) => ({
        label: deviceName(m),
        symbol: "server.rack",
        checked: targetId() === m.id,
        onSelect: () => {
          targetId.set(m.id);
          if (term) void startRemoteShell(term, m.id);
        },
      })),
    ]);
  };

  cleanup(() => teardown());

  return (
    <View testID="terminal-pane" class="flex-1 p-2.5 gap-2">
      <View class="flex-row items-center justify-between px-1">
        <Button
          testID="terminal-target-btn"
          onPress={openTargetMenu}
          class="h-6 rounded-md border border-hairline bg-card/75 px-2 flex-row items-center gap-1.5 hover:bg-muted transition-colors"
        >
          <StatusDot tone={remotePty || child ? "running" : "neutral"} size={6} />
          <Text class="text-[12px] font-medium text-foreground">{statusText()}</Text>
          <Icon name="chevron-down" size={10.5} tone="muted" />
        </Button>
        <GlassIconButton
          icon="refresh"
          accessibilityLabel="重连终端"
          onPress={() => {
            if (!term) return;
            if (targetId() === "local") startLocalShell(term);
            else void startRemoteShell(term, targetId());
          }}
        />
      </View>

      <Terminal
        ref={(ref) => {
          term = ref;
          if (!child && !remotePty) {
            startLocalShell(ref);
          }
        }}
        accessibilityLabel="Cairn 原生终端"
        cursorClass="bg-accent"
        cursorBlink
        onData={({ data }) => {
          if (remotePty) {
            remotePty.write(data);
            return;
          }
          if (child) {
            try {
              child.write(data);
            } catch {
            }
            return;
          }
          if (term) term.write(data);
        }}
        class="flex-1 rounded-xl border border-hairline bg-card/85 px-3 py-2"
      />
    </View>
  );
}

function MemoryTab() {
  const editingId = signal<string | null>(null);
  const draftContent = signal("");
  const query = signal("");
  const scope = (id?: string | null) =>
    id ? (bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "项目") : "全局";
  const filtered = () =>
    memories().filter(
      (m) =>
        m.id === editingId() ||
        [scope(m.projectId), m.title, m.name, m.path, m.content, m.body]
          .join(" ")
          .toLowerCase()
          .includes(query().trim().toLowerCase()),
    );

  return (
    <Scroll class="flex-1" contentClass="p-3 gap-2">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-[12px] font-semibold text-muted-foreground">记忆 {filtered().length}</Text>
        <GlassIconButton
          icon="refresh"
          accessibilityLabel="刷新记忆"
          onPress={() => void loadMemories()}
        />
      </View>
      <If when={memoriesLoading()}>
        <Text class="px-1 text-[13px] text-muted-foreground">正在加载记忆…</Text>
      </If>
      <If when={memoriesError()}>
        <View class="rounded-lg bg-status-error-soft p-2.5">
          <Text class="text-[13px] text-status-error">{memoriesError()}</Text>
        </View>
      </If>
      <If when={!memoriesLoading() && memories().length === 0 && !memoriesError()}>
        <View class="rounded-xl border border-hairline bg-card/80 p-3">
          <Text class="text-[13px] text-muted-foreground">暂无记忆条目。</Text>
        </View>
      </If>
      <Input
        testID="memory-search"
        value={query()}
        onChange={(e) => query.set(e.value)}
        placeholder="搜索项目、标题和内容"
        class="h-8 rounded-xl bg-muted px-3 text-[13px] text-foreground"
      />
      <If when={memories().length > 0 && !filtered().length}>
        <Text class="p-2 text-[13px] text-muted-foreground">没有匹配的记忆</Text>
      </If>
      <Each of={filtered()} key={(m) => m.id}>
        {(m) => {
          const isEditing = () => editingId() === m().id;
          return (
            <View class="border-b border-hairline px-2 py-3 gap-1.5">
              <Button
                onPress={() => {
                  if (isEditing()) {
                    editingId.set(null);
                  } else {
                    editingId.set(m().id);
                    draftContent.set(m().content ?? m().body ?? "");
                  }
                }}
                class="flex-row items-center justify-between gap-2"
              >
                <Text
                  class="flex-1 text-[13px] font-medium text-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {m().title ?? m().name ?? m().path ?? m().id}
                </Text>
                <Icon name={isEditing() ? "chevron-down" : "chevron-right"} size={14} />
              </Button>
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {scope(m().projectId)}
                  {m().layer === "core" ? " · 自动注入" : ""}
                </Text>
                <Text class="text-[12px] text-muted-foreground">{formatRelativeAge(m().updatedAt)}</Text>
              </View>
              <If when={!isEditing() && Boolean(m().content ?? m().body)}>
                <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 2 }}>
                  {m().content ?? m().body}
                </Text>
              </If>
              <If when={isEditing()}>
                <View class="gap-2 pt-1">
                  <Input
                    value={draftContent()}
                    onChange={(e) => draftContent.set(e.value)}
                    multiline
                    class="min-h-[84px] rounded-lg border border-hairline bg-background p-2 text-[13px] text-foreground"
                  />
                  <View class="flex-row items-center justify-between gap-2">
                    <MacButton
                      size="sm"
                      label="删除"
                      variant="subtle"
                      onPress={() => {
                        void removeMemory(m().id).then((ok) => {
                          if (ok) editingId.set(null);
                        });
                      }}
                    />
                    <View class="flex-row gap-1.5">
                      <MacButton size="sm" label="取消" onPress={() => editingId.set(null)} />
                      <MacButton
                        size="sm"
                        variant="primary"
                        label="保存"
                        onPress={() => {
                          void saveMemoryEdit(m().id, draftContent(), m().title ?? undefined).then(
                            (ok) => {
                              if (ok) editingId.set(null);
                            },
                          );
                        }}
                      />
                    </View>
                  </View>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </Scroll>
  );
}

export function RightToolbar(props: { width: number }) {
  const trackWidth = () => props.width - 20 - 116;
  const compact = () => rightTabs().length * 88 > trackWidth() - 24;
  const overflow = () => rightTabs().length > 1 && (rightTabs().length - 1) * 32 + 96 > trackWidth() - 24;
  const visibleTabs = () => {
    const tabs = rightTabs();
    if (!overflow()) return tabs;
    const count = Math.max(1, 1 + Math.floor((trackWidth() - 128) / 32));
    const last = Math.max(
      count - 1,
      tabs.findIndex((t) => t.id === activeRightTabId()),
    );
    return tabs.slice(last - count + 1, last + 1);
  };

  return (
    <View
      testID="right-toolbar"
      style={{ position: "absolute", top: 8, right: 10, width: rightOpen() ? props.width - 20 : 36 }}
      class="h-9 flex-row items-center justify-end gap-1.5"
    >
      <If when={rightOpen()}>
        <View
          style={glassTrackStyle}
          class={`h-9 flex-1 min-w-0 flex-row items-center px-1 gap-0.5 overflow-hidden ${
            isMac ? "border-[0.5px] border-glass-border" : "bg-glass-surface border border-glass-border"
          }`}
        >
          <View class="flex-1 flex-row items-center gap-0.5 min-w-0 overflow-hidden">
            <Each of={visibleTabs()} key={(t) => t.id}>
              {(tab) => {
                const isActive = () => activeRightTabId() === tab().id;
                const iconOnly = () => compact() && !isActive();
                const closable = () =>
                  rightTabs().length > 1 || tab().kind === "output-preview" || tab().kind === "computer-live";
                return (
                  <View
                    testID={`right-pill-${tab().kind}`}
                    class={`group h-7 ${iconOnly() ? "w-7 shrink-0 justify-center" : "flex-1 min-w-0 max-w-[180px] px-1"} rounded-full flex-row items-center ${
                      isActive()
                        ? "bg-background border border-resize/55 shadow-sm"
                        : "hover:bg-foreground/[0.06]"
                    }`}
                  >
                    <If when={!iconOnly() && closable()}>
                      <Button
                        testID={`right-close-tab-${tab().id}`}
                        accessibilityLabel={`关闭 ${tab().title}`}
                        onPress={() => closeRightTab(tab().id)}
                        class={`h-5 w-5 rounded-full items-center justify-center shrink-0 hover:bg-foreground/10 ${
                          isActive() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                        }`}
                      >
                        <Icon name="close" size={11} tone="muted" strokeWidth={2.1} />
                      </Button>
                    </If>
                    <Button
                      accessibilityLabel={tab().title}
                      onPressDown={() => activateRightTab(tab().id)}
                      onPress={() => activateRightTab(tab().id)}
                      class="flex-1 h-7 flex-row items-center justify-center gap-1.5 min-w-0"
                    >
                      <Icon name={tabIconName(tab().kind)} size={14} tone={isActive() ? "fg" : "muted"} />
                      <If when={!iconOnly()}>
                        <Text
                          class={`min-w-0 shrink text-[13px] ${
                            isActive() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"
                          }`}
                          style={{ numberOfLines: 1 }}
                        >
                          {tab().title}
                        </Text>
                      </If>
                    </Button>
                    <If when={!iconOnly() && closable()}>
                      <View class="w-4 shrink-0" />
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
        <GlassPillGroup class="shrink-0">
          <If when={overflow()}>
            <GlassIconButton
              icon="chevron-down"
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
            />
          </If>
          <NativeMenuButton
            testID="right-newtab-btn"
            ref={(r) => {
              newTabButton = r;
            }}
            accessibilityLabel="新增右侧标签页"
            items={rightTabMenuItems}
            zoom={appZoom()}
            class="h-8 w-8 rounded-full items-center justify-center shrink-0 hover:bg-sidebar-accent/55 active:bg-foreground/15"
          >
            <Icon name="plus" size={16} tone="fg" strokeWidth={2.2} />
          </NativeMenuButton>
          <GlassIconButton
            testID="right-expand-btn"
            icon={rightExpanded() ? "minimize" : "maximize"}
            accessibilityLabel={rightExpanded() ? "还原右侧面板" : "放大右侧面板"}
            active={rightExpanded()}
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
  const bodyMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let prevTabKey = "";

  effect(() => {
    const key = activeRightTabId();
    if (key === prevTabKey) return;
    prevTabKey = key;
    void bodyMotion.play({
      duration: 160,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [0.35, 1], translateY: [4, 0] },
    });
  });

  const activeTab = () => activeRightTabObj();
  return (
    <View testID="right-panel" class="flex-1 bg-panel border-l border-border"
          onLayout={(e) => { if (e.bounds.size.width > 0) props.onWidth(e.bounds.size.width); }}>
      <TitleBar class="h-[52px] w-full" />

      <View class="flex-1" style={bodyMotion.style}>
        <If when={activeTab()?.kind === "tasks"}>
          <TasksTab />
        </If>
        <If when={activeTab()?.kind === "outputs"}>
          <OutputsTab />
        </If>
        <If when={activeTab()?.kind === "output-preview" ? activeTab() : null}>
          {(tab) => <OutputPreviewTab tab={tab()} />}
        </If>
        <If when={activeTab()?.kind === "computers"}>
          <ComputersTab />
        </If>
        <If when={activeTab()?.kind === "computer-live" ? activeTab() : null}>
          {(tab) => <ComputerLiveTab tab={tab()} />}
        </If>
        <If when={activeTab()?.kind === "terminal" ? activeTab() : null}>
          {(tab) => <TerminalTab tabId={tab().id} />}
        </If>
        <If when={activeTab()?.kind === "memory"}>
          <MemoryTab />
        </If>
      </View>
    </View>
  );
}
