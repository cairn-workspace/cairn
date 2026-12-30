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

const HISTORY = Array.from({ length: 8 }, (_, idx) => [
  {
    id: `m-u${idx}`,
    role: "user" as const,
    content: `用户提问 ${idx}：请检查长对话流式输出时，往上翻看历史记录的滚动自由度。`,
    createdAt: T0 + idx * 10_000,
  },
  {
    id: `m-a${idx}`,
    role: "assistant" as const,
    content: `历史回复 ${idx}：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。`,
    createdAt: T0 + idx * 10_000 + 3_000,
  },
]).flat();

let chunkSeq = 0;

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
  coordinatorSessions.set([]);
};

const resetHistory = () => {
  chunkSeq = 0;
  batch(() => {
    seedBase(false);
    activeRun.set(null);
    liveStreamText.set("");
    messages.set([...HISTORY]);
  });
};

const startStream = () => {
  chunkSeq = 0;
  batch(() => {
    seedBase(true);
    activeRun.set({ phase: "chief" });
    liveStreamText.set("");
    messages.set([...HISTORY]);
  });
};

const pushChunk = () => {
  chunkSeq += 1;
  const line = `流式段落 #${chunkSeq}：这是持续生成的长回复内容，用于验证用户上翻时视口不会被强制拉回底部。`;
  batch(() => {
    liveActivity.set("");
    liveStreamText.update((prev) => (prev ? `${prev}\n\n${line}` : line));
  });
};

const finishStream = () => {
  const finalText = liveStreamText();
  batch(() => {
    seedBase(false);
    activeRun.set(null);
    liveStreamText.set("");
    if (finalText) {
      messages.set([
        ...HISTORY,
        { id: "m-streamed", role: "assistant", content: finalText, createdAt: T0 + 200_000 },
      ]);
    }
  });
};

resetHistory();

mount(() => (
  <View class="flex-1 bg-background">
    <ConversationPane />
    <View class="absolute top-0 left-0 flex-row opacity-0" style={{ zIndex: 100 }}>
      <Button testID="start-stream" onPress={startStream} class="h-4 w-4" />
      <Button testID="push-chunk" onPress={pushChunk} class="h-4 w-4" />
      <Button testID="finish-stream" onPress={finishStream} class="h-4 w-4" />
    </View>
  </View>
));
