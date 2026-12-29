import { batch, mount, View } from "nsh";
import { Button } from "nsh/base";
import { ConversationPane } from "../src/features/conversation/ConversationPane";
import { coordinatorSessions } from "../src/store/app-store/oar-streams";
import {
  activeRun,
  activeView,
  bootstrapData,
  connectionState,
  liveActivity,
  liveStreamText,
  liveStreamThinking,
  messages,
  messagesLoading,
} from "../src/store/app-store/state";

const T0 = 1_790_000_000_000;

const LONG_BRIEFING =
  "先核对 apps/nsh/src/lib/transcript-follow.ts 中的 shouldFollowLayout 触发条件，再检查 ConversationPane.tsx 的 onTranscriptScroll 和 60ms 定时器清理逻辑，确认展开派发 Worker 卡片时不会将视口向上跳动，并补充 red-first 回归测试和 macOS Light 模式真实截图证据以验证流式输出到落盘消息的垂直位置稳定性。";

const DISPATCH_INPUT = {
  title: "修复展开派发卡片与流式落盘时的视口跳动",
  projectId: "cairn",
  machineId: "Mac mini",
  model: "anthropic/claude-sonnet-4-6",
  briefing: LONG_BRIEFING,
};

const STREAM_REPLY =
  "已完成布局稳定性排查：\n\n1. 移除空闲状态下 `shouldFollowLayout` 的 `moved > 0` 触发条件。\n2. 展开工具详情卡片前暂停自动跟随，确保点击行原地锚定。\n3. 流式输出容器预留底部操作栏高度，落盘后无垂直跳动。";

const seedBase = (running: boolean) => {
  bootstrapData.set({
    teamId: "team-demo",
    user: { id: "u1", name: "Ian", locale: "zh-CN" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
    todos: [],
    chiefThreads: [
      {
        id: "coord-1",
        projectId: null,
        title: "Coordinator",
        activeRun: running ? { phase: "chief" } : null,
        pending: [],
      },
    ],
    coordinatorChief: { threadId: "coord-1", chief: { chief: { id: "coord-1" } } },
  });
  activeView.set({ kind: "coordinator" });
  connectionState.set("connected");
  messagesLoading.set(false);
  liveStreamThinking.set(false);
  liveActivity.set("");
};

const HISTORY = [
  { id: "m-u0", role: "user", content: "帮我看一下最近会话页面的滚动体验问题。", createdAt: T0 },
  {
    id: "m-a0",
    role: "assistant",
    content: "好的，我先整理了几个最影响阅读体验的场景：\n\n- 空闲时点击「派发 Worker」展开详情，整页会被拉回底部。\n- 流式输出结束落盘后，回复高度变化导致轻微跳动。",
    createdAt: T0 + 2000,
  },
  { id: "m-u1", role: "user", content: "把历史记录和派发记录再检查一遍，确认没有别的隐患。", createdAt: T0 + 5000 },
  {
    id: "m-a1",
    role: "assistant",
    content: "已确认以下附加问题：\n\n- `ConversationPane` 中存在未清理的 60ms `setTimeout`。\n- 多步执行记录结束时如果立刻折叠，会把正在阅读的答案向上拽走。\n- `dispatch_task` 直接展示整段原始 JSON，撑爆屏幕高度。",
    createdAt: T0 + 8000,
  },
  { id: "m-u2", role: "user", content: "请派发一个 Worker 修复这些问题。", createdAt: T0 + 12_000 },
];

const showDispatch = () => {
  batch(() => {
    seedBase(false);
    activeRun.set(null);
    liveStreamText.set("");
    liveActivity.set("");
    messages.set([
      ...HISTORY,
      { id: "m-a2", role: "assistant", content: "已派发 Worker 处理布局稳定性与折叠锚定。", createdAt: T0 + 16_000 },
    ]);
    coordinatorSessions.set([[
      { sessionId: "co-1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: T0 + 12_500, kind: "user", payload: { text: "请派发一个 Worker 修复这些问题。" } },
      {
        sessionId: "co-1",
        runEpoch: 1,
        oarSeq: 2,
        globalSeq: 2,
        at: T0 + 13_000,
        kind: "tool",
        payload: {
          callId: "dispatch-1",
          stage: "started",
          tool: "mcp__cairn__dispatch_task",
          input: DISPATCH_INPUT,
        },
      },
      {
        sessionId: "co-1",
        runEpoch: 1,
        oarSeq: 3,
        globalSeq: 3,
        at: T0 + 14_500,
        kind: "tool",
        payload: {
          callId: "dispatch-1",
          stage: "ended",
          tool: "mcp__cairn__dispatch_task",
          input: DISPATCH_INPUT,
          result: "ok",
          output: "dispatched",
        },
      },
      { sessionId: "co-1", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: T0 + 15_000, kind: "lifecycle", payload: { event: "turn_ended" } },
    ]]);
  });
};

const showStreaming = () => {
  batch(() => {
    seedBase(true);
    activeRun.set({ phase: "chief" });
    coordinatorSessions.set([]);
    messages.set([...HISTORY]);
    liveActivity.set("正在组织回复");
    liveStreamText.set(STREAM_REPLY);
  });
};

const showSettled = () => {
  batch(() => {
    seedBase(false);
    activeRun.set(null);
    coordinatorSessions.set([]);
    liveActivity.set("");
    liveStreamText.set("");
    messages.set([
      ...HISTORY,
      { id: "m-settled", role: "assistant", content: STREAM_REPLY, createdAt: T0 + 18_000 },
    ]);
  });
};

showDispatch();

mount(() => (
  <View class="flex-1 bg-background">
    <ConversationPane />
    <View class="absolute top-0 left-0 flex-row opacity-0">
      <Button testID="stage-dispatch" onPress={showDispatch} class="h-1 w-1" />
      <Button testID="stage-streaming" onPress={showStreaming} class="h-1 w-1" />
      <Button testID="stage-settled" onPress={showSettled} class="h-1 w-1" />
    </View>
  </View>
));
