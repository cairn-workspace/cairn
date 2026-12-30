import { batch, mount, Text, View } from "nsh";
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
const PAIR_COUNT = 110;
const TASK_COUNT = 56;
const TINY_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const buildRichReply = (idx: number): string => {
  const anchor = idx === 108 ? "BULK-ANCHOR-108" : `BULK-ROW-${idx}`;
  if (idx % 3 === 0) {
    return [
      `${anchor} — Code analysis snapshot #${idx}`,
      "```ts",
      `export function verifyBatch_${idx}(items: readonly number[]): number {`,
      `  return items.reduce((acc, value, offset) => acc + value * (offset + ${idx + 1}), 0);`,
      "}",
      "```",
    ].join("\n");
  }
  if (idx % 3 === 1) {
    return [
      `${anchor} — Metrics table #${idx}`,
      "| Metric | Baseline | Current | Delta |",
      "| --- | --- | --- | --- |",
      `| Scroll Drift | 0px | 0px | stable |`,
      `| Active Tasks | 56 | ${56 - (idx % 5)} | ok |`,
    ].join("\n");
  }
  return [
    `${anchor} — Inline visual artifact #${idx}`,
    `![stress-chart-${idx}](${TINY_PNG_DATA_URI})`,
    `Summary paragraph for turn ${idx} verifying long conversation stability under concurrent streaming.`,
  ].join("\n\n");
};

const HISTORY = Array.from({ length: PAIR_COUNT }, (_, idx) => [
  {
    id: `bulk-u-${idx}`,
    role: "user" as const,
    content: `Stress prompt ${idx}: inspect long history stability with code, tables, and images.`,
    createdAt: T0 + idx * 10_000,
  },
  {
    id: `bulk-a-${idx}`,
    role: "assistant" as const,
    content: buildRichReply(idx),
    createdAt: T0 + idx * 10_000 + 3_000,
  },
]).flat();

const buildTodos = (tick: number) =>
  Array.from({ length: TASK_COUNT }, (_, idx) => {
    const status =
      (idx + tick) % 4 === 0
        ? "in_progress"
        : (idx + tick) % 4 === 1
          ? "completed"
          : "open";
    return {
      id: `stress-todo-${idx}`,
      projectId: "p1",
      title: `Concurrent stress task #${idx} (tick ${tick})`,
      status,
      updatedAt: T0 + tick * 1000 + idx * 10,
    };
  });

let chunkSeq = 0;
let taskTick = 0;

const seedBase = (running: boolean, tick: number) => {
  bootstrapData.set({
    teamId: "team-stress",
    user: { id: "u1", name: "Ian", locale: "en-US" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
    todos: buildTodos(tick),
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

const resetStressState = () => {
  chunkSeq = 0;
  taskTick = 0;
  batch(() => {
    seedBase(false, 0);
    activeRun.set(null);
    liveStreamText.set("");
    messages.set([...HISTORY]);
  });
};

const startStream = () => {
  chunkSeq = 0;
  batch(() => {
    seedBase(true, taskTick);
    activeRun.set({ phase: "chief" });
    liveStreamText.set("");
    messages.set([...HISTORY]);
  });
};

const pushChunk = () => {
  chunkSeq += 1;
  const line = `STREAM-STRESS-CHUNK-${chunkSeq}: concurrent markdown update while reading 220-message history.`;
  batch(() => {
    liveActivity.set("");
    liveStreamText.update((prev) => (prev ? `${prev}\n\n${line}` : line));
  });
};

const tickTasks = () => {
  taskTick += 1;
  const current = bootstrapData();
  if (!current) return;
  bootstrapData.set({
    ...current,
    todos: buildTodos(taskTick),
  });
};

const finishStream = () => {
  const finalText = liveStreamText();
  batch(() => {
    seedBase(false, taskTick);
    activeRun.set(null);
    liveStreamText.set("");
    if (finalText) {
      messages.set([
        ...HISTORY,
        { id: "bulk-streamed-final", role: "assistant", content: finalText, createdAt: T0 + 2_500_000 },
      ]);
    }
  });
};

resetStressState();

mount(() => (
  <View class="flex-1 bg-background">
    <ConversationPane />
    <View class="absolute top-0 left-0 flex-row opacity-0" style={{ zIndex: 100 }}>
      <Text testID="stress-metrics">
        {() =>
          `STRESS_METRICS messages=${messages().length} tasks=${bootstrapData()?.todos?.length ?? 0} running=${activeRun() ? 1 : 0}`
        }
      </Text>
      <Button testID="start-stream" onPress={startStream} class="h-4 w-4" />
      <Button testID="push-chunk" onPress={pushChunk} class="h-4 w-4" />
      <Button testID="tick-tasks" onPress={tickTasks} class="h-4 w-4" />
      <Button testID="finish-stream" onPress={finishStream} class="h-4 w-4" />
    </View>
  </View>
));
