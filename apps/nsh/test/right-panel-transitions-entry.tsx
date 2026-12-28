import { mount, signal, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { ConversationPane } from "../src/components/ConversationPane";
import { RightPanel, RightToolbar } from "../src/components/RightPanel";
import { Sidebar } from "../src/components/Sidebar";
import { mainWindowPanelBounds, rightPanelTargetGeometry } from "../src/lib/window-layout";
import { toggleRightExpanded, toggleRightPanel } from "../src/store/app-store/panels";
import {
  activeRightTabId,
  activeView,
  bootstrapData,
  connectionState,
  messages,
  messagesLoading,
  rightExpanded,
  rightOpen,
  rightTabs,
  rightWidth,
  sidebarOpen,
  sidebarWidth,
} from "../src/store/app-store/state";
import { taskThreads } from "../src/store/app-store/task-threads";
import { rightSlide, sidebarSlide } from "../src/ui/panel-slide";
import { SlidingPanel } from "../src/ui/sliding-panel";

const T0 = 1_790_000_000_000;
const DIVIDER_PX = 1;
const COLLAPSED_ACTIONS_RESERVE = 140;

function seedWorkspace() {
  bootstrapData.set({
    teamId: "team-demo",
    user: { id: "u1", name: "Ian", locale: "zh-CN" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
    todos: [
      {
        id: "todo-worker-1",
        projectId: "p1",
        title: "同步右侧面板折叠动画与最大化平滑过渡验证任务",
        phase: "running",
        section: "running",
        lastRunAt: T0 + 5000,
      },
    ],
    chiefThreads: [
      {
        id: "coord-1",
        projectId: null,
        title: "Coordinator",
        activeRun: null,
        pending: [],
      },
    ],
    coordinatorChief: { threadId: "coord-1", chief: { chief: { id: "coord-1" } } },
  });
  activeView.set({ kind: "coordinator" });
  connectionState.set("connected");
  messagesLoading.set(false);
  messages.set([
    { id: "m1", role: "user", content: "请排查右侧面板收起和最大化过渡动画的同步性。", createdAt: T0 },
    {
      id: "m2",
      role: "assistant",
      content: "已将 `RightPanel` 与 `right-tab-track` 统一到 180ms 的 `rightSlide` 时钟，并为 `toggleRightExpanded` 接入 `animateLayout(\"fold\", 180)` 与单帧确定性宽度计算。",
      createdAt: T0 + 2000,
    },
  ]);
  taskThreads.set({
    "todo-worker-1": {
      todoId: "todo-worker-1",
      sessionId: "sess-worker-1",
      buildId: null,
      records: [],
      recordsLoading: false,
      recordsError: null,
      reconnecting: false,
      earlierLoading: false,
      session: null,
      messages: [
        { id: "wm1", role: "user", content: "检查 RightPanel 收起时 Worker 页面是否与顶部标签栏同步滑出。", createdAt: T0 + 3000 },
        {
          id: "wm2",
          role: "assistant",
          content: "已确认 `RightPanel` 保留 `bg-panel` 且移除第 0 帧 `opacity: 0`，由 `SlidingPanel` 统一驱动 `translateX` 与 `fade()`。",
          createdAt: T0 + 4000,
        },
      ],
      messagesLoading: false,
      messagesError: null,
      artifacts: [],
      pendingInputs: [],
      sending: false,
      helperSessions: [],
      nativeAgents: [],
      helperView: null,
      handoffTargets: [],
      handoffTargetsLoading: false,
      handoffTargetsError: null,
      handoffBusyMachineId: null,
      handoffError: null,
    },
  });
  sidebarOpen.set(true);
  sidebarWidth.set(240);
  rightWidth.set(380);
  rightExpanded.set(false);
  rightTabs.set([
    { id: "tab-worker-1", kind: "task-thread", title: "同步右侧面板折叠动画与最大化平滑过渡验证任务", todoId: "todo-worker-1" },
    { id: "tab-tasks", kind: "tasks", title: "任务" },
    { id: "tab-outputs", kind: "outputs", title: "产出" },
  ]);
  activeRightTabId.set("tab-worker-1");
  rightOpen.set(true);
}

function RightPanelTransitionsScene() {
  seedWorkspace();
  sidebarSlide.follow();
  rightSlide.follow();
  const rootWidth = signal(1280);
  const sidebarLaid = signal(240);
  const railLaid = signal(380);
  const bounds = () =>
    mainWindowPanelBounds(rootWidth(), { sidebarVisible: sidebarSlide.mounted(), rightVisible: rightSlide.mounted() });
  const rightGeometry = () =>
    rightPanelTargetGeometry({
      containerWidth: rootWidth(),
      sidebarOpen: sidebarSlide.mounted(),
      sidebarWidth: sidebarLaid(),
      rightWidth: rightWidth(),
      rightExpanded: rightExpanded(),
      dividerPx: DIVIDER_PX,
      collapsedActionsReserve: COLLAPSED_ACTIONS_RESERVE,
      laidOutRailWidth: railLaid(),
    });

  setTimeout(() => toggleRightExpanded(), 1000);
  setTimeout(() => toggleRightExpanded(), 2600);
  setTimeout(() => toggleRightPanel(), 4200);
  setTimeout(() => toggleRightPanel(), 5800);
  setTimeout(() => toggleRightExpanded(), 7200);
  setTimeout(() => toggleRightPanel(), 8600);
  setTimeout(() => toggleRightPanel(), 10200);

  return (
    <View
      testID="right-panel-transitions-root"
      class="flex-1 bg-background"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) rootWidth.set(e.bounds.size.width);
      }}
    >
      <ResizablePanelGroup axis="horizontal" handleClass="w-[2px] bg-transparent" class="flex-1">
        <ResizablePanel visible={sidebarSlide.mounted()} size={sidebarWidth()} minSize={bounds().sidebarMin} maxSize={bounds().sidebarMax}>
          <View class="flex-1" onLayout={(e) => { if (e.bounds.size.width > 0) sidebarLaid.set(e.bounds.size.width); }}>
            <SlidingPanel slide={sidebarSlide} side="left" width={sidebarLaid()}>
              <Sidebar />
            </SlidingPanel>
          </View>
        </ResizablePanel>
        <ResizablePanel visible={!rightExpanded() || rightSlide.leaving()} minSize={rightSlide.leaving() ? 0 : bounds().centerMin} style={{ overflow: "visible" }}>
          <View class="flex-1" style={{ marginRight: rightSlide.leaving() ? -(rightGeometry().panelWidth + DIVIDER_PX) : 0 }}>
            <ConversationPane />
          </View>
        </ResizablePanel>
        <ResizablePanel
          visible={rightSlide.mounted()}
          size={rightSlide.leaving() ? rightGeometry().panelWidth : rightExpanded() ? undefined : rightWidth()}
          minSize={bounds().rightMin}
          maxSize={rightExpanded() ? undefined : bounds().rightMax}
          style={{ zIndex: rightSlide.moving() ? 1 : 0, overflow: "visible" }}
        >
          <View class="flex-1" onLayout={(e) => { if (e.bounds.size.width > 0) railLaid.set(e.bounds.size.width); }}>
            <SlidingPanel slide={rightSlide} side="right" width={rightGeometry().panelWidth}>
              <RightPanel />
            </SlidingPanel>
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>
      <RightToolbar width={rightGeometry().toolbarWidth} slideWidth={rightGeometry().panelWidth} />
    </View>
  );
}

mount(() => <RightPanelTransitionsScene />);
