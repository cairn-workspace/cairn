import { batch, effect, signal, untracked, View } from "nsh";
import type { CairnBootstrap, CairnTodo } from "../../api/types";
import { getLocale, t } from "../../i18n";
import { animateLayout } from "../../lib/animate-layout";
import { SCENE_BEATS_MS, SCENE_OPENED_TASK, sceneTaskRecords } from "../../lib/scene-script";
import {
  activeRightTabId,
  activeRun,
  bootstrapData,
  connectionState,
  coordinatorSessions,
  emptyTaskThread,
  liveStreamText,
  messages,
  rightOpen,
  rightTabs,
  rightWidth,
  showWorkspace,
  sidebarLaidWidth,
  sidebarOpen,
  syncModelChoiceFromBootstrap,
  taskThreads,
} from "../../store/app-store";
import { rightSlide } from "../../ui/panel-slide";
import { TRAFFIC_LIGHT_DOTS } from "../../ui/surface-tokens";
import { ConversationPane } from "../conversation/ConversationPane";
import { foldedTaskSections, RightPanel, RightToolbar } from "./RightPanel";
import { Sidebar, TopActionsCapsule } from "./Sidebar";
import { createScenePlay } from "./WelcomeScene";

export const PRODUCT_WINDOW = { side: 252, panel: 340, sideFrom: 930, panelFrom: 700 } as const;
export const scenePaused = signal(false);
const AGAIN_AFTER_MS = 7000;
const TASKS_TAB = "tab-tasks";
const TASK_TAB = "tab-scene-task";

const workspaceOf = (todos: CairnTodo[]) =>
  ({
    teamId: "scene",
    user: { id: "u", name: "Lin", locale: getLocale() === "en-US" ? "en" : "zh" },
    projects: [
      { id: "site", name: t("scene.project.site"), icon: "globe", color: "slate" },
      { id: "shop", name: t("scene.project.shop"), icon: "rocket", color: "teal" },
      { id: "trips", name: t("scene.project.trips"), icon: "compass", color: "amber", group: t("scene.group.daily") },
      { id: "weekly", name: t("scene.project.weekly"), icon: "book-open", color: "plum", group: t("scene.group.daily") },
    ],
    todos,
    machines: [],
    teams: [],
    prs: [],
    chiefThreads: [{ id: "scene-chief", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "scene-chief", chief: { context: { tokens: 118_000, contextWindow: 960_000, compactAt: 367_000 } } },
    skills: [],
    providers: { providers: [] },
    modelSources: {
      sources: [
        { runtime: "claude", provider: "anthropic", providerLabel: "Anthropic", runnable: true, models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high", "max"], thinkingDefault: "high" }, { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels: ["low", "medium", "high", "max"], thinkingDefault: "high" }] },
      ],
    },
    routingSettings: { rules: [], ruleIssues: [] },
    topModels: { models: [{ provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high" }], updatedAt: 0 },
  }) as unknown as CairnBootstrap;

export function ProductScene() {
  const play = createScenePlay({ withEarlier: true, againAfterMs: AGAIN_AFTER_MS, paused: scenePaused });
  const width = signal(0);
  const withSide = () => width() >= PRODUCT_WINDOW.sideFrom;
  const withPanel = () => width() >= PRODUCT_WINDOW.panelFrom;
  connectionState.set("connected");
  foldedTaskSections.set({});
  sidebarLaidWidth.set(PRODUCT_WINDOW.side);
  rightWidth.set(PRODUCT_WINDOW.panel);
  rightSlide.follow();
  sidebarOpen.set(true);
  effect(() => {
    rightOpen.set(withPanel());
  });
  bootstrapData.set(workspaceOf(untracked(play.todos)));
  untracked(() => syncModelChoiceFromBootstrap(bootstrapData(), { kind: "coordinator" }));
  effect(() => {
    const todos = play.todos();
    untracked(() => showWorkspace(workspaceOf(todos)));
  });
  effect(() => {
    const shown = play.messages();
    const records = play.records();
    const running = play.running();
    const writing = play.writing();
    untracked(() =>
      batch(() => {
        messages.set(shown);
        coordinatorSessions.set([records]);
        activeRun.set(running ? { id: "scene-run" } : null);
        liveStreamText.set(writing);
      }),
    );
  });
  const taskOpen = () => play.now() >= SCENE_BEATS_MS.opened;
  effect(() => {
    const open = taskOpen();
    untracked(() => {
      const start = play.start();
      if (open) {
        taskThreads.set({ [SCENE_OPENED_TASK]: { ...emptyTaskThread(SCENE_OPENED_TASK), sessionId: `scene-${SCENE_OPENED_TASK}`, records: sceneTaskRecords(start) } });
        animateLayout();
      }
      batch(() => {
        rightTabs.set([
          { id: TASKS_TAB, kind: "tasks", title: t("storePanels.tab.tasks") },
          ...(open ? [{ id: TASK_TAB, kind: "task-thread" as const, title: t("scene.task.signups"), todoId: SCENE_OPENED_TASK }] : []),
        ]);
        activeRightTabId.set(open ? TASK_TAB : TASKS_TAB);
      });
    });
  });
  return (
    <View
      testID="product-scene"
      accessibilityLabel={t("scene.label")}
      onLayout={(e) => width.set(e.bounds.size.width)}
      class="flex-1 flex-row overflow-hidden bg-background"
      style={{ pointerEvents: "none" }}
    >
      <If when={withSide()}><View style={{ width: PRODUCT_WINDOW.side }}><Sidebar /></View></If>
      <View class="min-w-0 flex-1"><ConversationPane /></View>
      <If when={withPanel()}><View style={{ width: PRODUCT_WINDOW.panel }}><RightPanel /></View></If>
      <If when={withSide()}>
        <View class="absolute flex-row gap-2" style={{ left: 16, top: 20 }}>
          <Each of={TRAFFIC_LIGHT_DOTS}>{(color) => <View class="h-3 w-3 rounded-full" style={{ backgroundColor: color() }} />}</Each>
        </View>
        <TopActionsCapsule windowButtons />
      </If>
      <If when={withPanel()}><RightToolbar /></If>
    </View>
  );
}
