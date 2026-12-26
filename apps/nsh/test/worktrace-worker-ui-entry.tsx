import { batch, Image, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../packages/shared/src/records/stream";
import { CHIEF_THREAD_ID_PREFIX } from "../../../packages/shared/src/records/chief";
import { orchestrationSourceRef } from "../../../packages/shared/src/records/todo";
import type { OarStreamRecord } from "../src/api/types";
import { AssistantReply, OarRecordRow } from "../src/components/ConversationMessageParts";
import { UserBubble } from "../src/components/MessageAttachments";
import { TaskFirstRequestMeta } from "../src/components/TaskOriginLink";
import { CheckoutBranchRow, traceText, WorkTraceDisclosure } from "../src/components/WorkTrace";
import { TaskThreadTab } from "../src/components/TaskThreadTab";
import { imageFileNameOf, localImageSrc } from "../src/lib/message-attachments";
import { formatMessageTime } from "../src/lib/format";
import { setLocale } from "../src/i18n";
import { type TaskOrigin } from "../src/lib/task-origin";
import { coordinatorFallbackTitle } from "../src/lib/trace-text";
import { groupOarRecords, taskCheckoutBranch, type TraceItem } from "../src/lib/work-trace";
import { activeView, bootstrapData, hostConfig, traceLocale } from "../src/store/app-store/state";
import { hostTrayState } from "../src/store/app-store/local-host";
import { emptyTaskThread, taskThreads } from "../src/store/app-store/task-threads";
import { MessageActions } from "../src/ui/copy-button";
import { CairnMark, Icon } from "../src/ui/icons";
import { TYPE } from "../src/ui/typography-tokens";
import { READING, TEXT_SELECTION_CLASS } from "../src/ui/surface-tokens";
import { FindableText } from "../src/components/ConversationFind";

type SceneId =
  | "thought-single"
  | "multi-tool"
  | "mcp"
  | "remembered"
  | "images-branch"
  | "no-recap"
  | "coord-a"
  | "coord-b";

const T0 = 1_798_270_000_000;
const HOME_DIR =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.HOME ??
  "";
const IMG_1 = `${HOME_DIR}/.cairn/previews/cairn-ux-audit/pr3/pr3-picker-loaded.png`;
const IMG_2 = `${HOME_DIR}/.cairn/previews/cairn-ux-audit/pr4/pr4-dispatch-after.png`;

const COORD_THREAD_ID = `${CHIEF_THREAD_ID_PREFIX}coord-1`;

const COORD_ORIGIN: TaskOrigin = {
  threadId: COORD_THREAD_ID,
  title: "Coordinator",
  view: { kind: "coordinator" },
};

const WORKER_TODO = {
  id: "t-worker-demo",
  title: "统一 WorkTrace 样式与总管消息适配",
  phase: "sleeping",
  status: "todo",
  projectId: "p1",
  sourceRef: orchestrationSourceRef(COORD_THREAD_ID),
  oarSessionId: "oar-worker-demo",
  execution: { machineId: "mac-local" },
  spec: "检查 WorkTrace 五处不统一并适配 Worker 内来自 Coordinator 的消息样式。",
};

const seedStore = () => {
  setLocale("zh-CN");
  batch(() => {
    bootstrapData.set({
      teamId: "team-demo",
      user: { id: "u1", name: "Ian", locale: "zh-CN" },
      selfMachineId: "mac-local",
      projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
      machines: [{ id: "mac-local", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
      todos: [WORKER_TODO as never],
      chiefThreads: [
        { id: COORD_THREAD_ID, projectId: null, title: "Coordinator", activeRun: null, pending: [] },
      ],
      coordinatorChief: { threadId: COORD_THREAD_ID, chief: { chief: { id: COORD_THREAD_ID } } },
    } as never);
    activeView.set({ kind: "worker", todoId: WORKER_TODO.id });
    hostConfig.set({ url: "http://127.0.0.1:0", token: "", source: "this-computer", runsTasksHere: true } as never);
    hostTrayState.set({ machineId: "mac-local", runner: "on" } as never);
  });
};

seedStore();

const SINGLE_THOUGHT_RECORDS: OarStreamRecord[] = [
  {
    sessionId: "s-thought",
    runEpoch: 1,
    oarSeq: 1,
    globalSeq: 1,
    at: T0,
    kind: "thinking",
    payload: {
      text: "先对比 `ThoughtRow` 和 `RememberedStepRow` 的图标语义：两者同时使用 `sparkles` 会造成视觉撞车。\n移除思考行左侧图标后，单步思考依然可以干净地外露在主对话流里。",
    },
  },
  {
    sessionId: "s-thought",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 3_200,
    kind: "assistant",
    payload: { text: "已确认方案：移除「已思考」左侧 icon，并保留单步思考外露在主层级。" },
  },
];

const MULTI_TOOL_RECORDS: OarStreamRecord[] = [
  { sessionId: "s-multi", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: T0, kind: "user", payload: { text: "检查并运行相关测试" } },
  {
    sessionId: "s-multi",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 500,
    kind: "thinking",
    payload: { text: "先读取 WorkTrace 组件定义，再运行单元检查确认没有样式偏移。" },
  },
  {
    sessionId: "s-multi",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: T0 + 2_000,
    kind: "tool",
    payload: {
      callId: "t-read",
      stage: "started",
      tool: "read_file",
      input: { path: "apps/nsh/src/components/WorkTrace.tsx", toolSummary: "读取 WorkTrace.tsx" },
    },
  },
  {
    sessionId: "s-multi",
    runEpoch: 1,
    oarSeq: 4,
    globalSeq: 4,
    at: T0 + 2_400,
    kind: "tool",
    payload: {
      callId: "t-read",
      stage: "ended",
      result: "ok",
      output: "export function WorkTraceDisclosure(...) { ... }",
    },
  },
  {
    sessionId: "s-multi",
    runEpoch: 1,
    oarSeq: 5,
    globalSeq: 5,
    at: T0 + 2_600,
    kind: "tool",
    payload: {
      callId: "t-cmd",
      stage: "started",
      tool: "bash",
      input: { command: "pnpm --filter @cairn/nsh exec nsh test Trace.test.tsx", toolSummary: "运行 Trace.test.tsx" },
    },
  },
  {
    sessionId: "s-multi",
    runEpoch: 1,
    oarSeq: 6,
    globalSeq: 6,
    at: T0 + 5_100,
    kind: "tool",
    payload: {
      callId: "t-cmd",
      stage: "ended",
      result: "ok",
      output: "Command exited with code 0.\nCommand output:\n18 pass, 0 fail (2.1s)",
    },
  },
  { sessionId: "s-multi", runEpoch: 1, oarSeq: 7, globalSeq: 7, at: T0 + 5_500, kind: "lifecycle", payload: { event: "turn_ended" } },
];

const MCP_RECORDS: OarStreamRecord[] = [
  { sessionId: "s-mcp", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: T0, kind: "user", payload: { text: "查询最近的 GitHub Issue 和 Linear 待办" } },
  {
    sessionId: "s-mcp",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 400,
    kind: "tool",
    payload: {
      callId: "mcp-1",
      stage: "started",
      tool: "call_mcp_tool",
      input: {
        ServerName: "github",
        ToolName: "list_issues",
        Arguments: { repo: "cairn-workspace/cairn", state: "open", labels: ["ux", "worktrace"], limit: 5 },
      },
    },
  },
  {
    sessionId: "s-mcp",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: T0 + 1_800,
    kind: "tool",
    payload: {
      callId: "mcp-1",
      stage: "ended",
      result: "ok",
      output: JSON.stringify({ count: 2, items: ["#7260 WorkTrace 样式统一", "#7261 macOS 退出 SIGABRT"] }, null, 2),
    },
  },
  {
    sessionId: "s-mcp",
    runEpoch: 1,
    oarSeq: 4,
    globalSeq: 4,
    at: T0 + 2_000,
    kind: "tool",
    payload: {
      callId: "mcp-2",
      stage: "started",
      tool: "connector_linear__list_issues",
      input: { team: "Cairn", status: "In Progress", priority: "High" },
    },
  },
  {
    sessionId: "s-mcp",
    runEpoch: 1,
    oarSeq: 5,
    globalSeq: 5,
    at: T0 + 2_900,
    kind: "tool",
    payload: {
      callId: "mcp-2",
      stage: "ended",
      result: "ok",
      output: "CAI-412: Unify WorkTrace expanded card geometry",
    },
  },
  { sessionId: "s-mcp", runEpoch: 1, oarSeq: 6, globalSeq: 6, at: T0 + 3_200, kind: "lifecycle", payload: { event: "turn_ended" } },
];

const REMEMBERED_RECORDS: OarStreamRecord[] = [
  { sessionId: "s-rem", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: T0, kind: "user", payload: { text: "记住：WorkTrace 思考行不放左侧 icon" } },
  {
    sessionId: "s-rem",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 500,
    kind: "tool",
    payload: {
      callId: "rem-1",
      stage: "started",
      tool: "memory_write",
      input: {
        action: "append",
        path: "preferences/worktrace-style.md",
        content: "已思考行不放左侧图标；sparkles 仅用于「记住了」；展开卡片统一圆角 10px 与 13px/20px 正文。",
      },
    },
  },
  {
    sessionId: "s-rem",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: T0 + 1_100,
    kind: "tool",
    payload: {
      callId: "rem-1",
      stage: "ended",
      result: "ok",
      output: JSON.stringify({
        ok: true,
        id: "mem-1",
        path: "preferences/worktrace-style.md",
        preview: "已思考行不放左侧图标；sparkles 仅用于「记住了」；展开卡片统一圆角 10px 与 13px/20px 正文。",
      }),
    },
  },
  { sessionId: "s-rem", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: T0 + 1_400, kind: "lifecycle", payload: { event: "turn_ended" } },
];

const IMAGES_BRANCH_RECORDS: OarStreamRecord[] = [
  { sessionId: "s-img", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: T0, kind: "user", payload: { text: "检查两张截图并新建分支" } },
  {
    sessionId: "s-img",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 300,
    kind: "tool",
    payload: {
      type: GIT_RECEIPT_STREAM_TYPE,
      name: "git_receipt",
      stage: "ended",
      result: "ok",
      output: {
        branch: "fix/pr5-worktrace-worker-ui",
        headSha: "843e859c4607ee9c8db9954cb7260687b11aadf2",
        ahead: 1,
        files: ["apps/nsh/src/components/WorkTrace.tsx"],
        pushed: false,
        reason: null,
      },
    },
  },
  {
    sessionId: "s-img",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: T0 + 600,
    kind: "tool",
    payload: { callId: "img-1", stage: "started", tool: "read_file", input: { path: IMG_1 } },
  },
  {
    sessionId: "s-img",
    runEpoch: 1,
    oarSeq: 4,
    globalSeq: 4,
    at: T0 + 900,
    kind: "tool",
    payload: { callId: "img-1", stage: "ended", result: "ok", output: "image/png" },
  },
  {
    sessionId: "s-img",
    runEpoch: 1,
    oarSeq: 5,
    globalSeq: 5,
    at: T0 + 1_100,
    kind: "tool",
    payload: { callId: "img-2", stage: "started", tool: "read_file", input: { path: IMG_2 } },
  },
  {
    sessionId: "s-img",
    runEpoch: 1,
    oarSeq: 6,
    globalSeq: 6,
    at: T0 + 1_400,
    kind: "tool",
    payload: { callId: "img-2", stage: "ended", result: "ok", output: "image/png" },
  },
  { sessionId: "s-img", runEpoch: 1, oarSeq: 7, globalSeq: 7, at: T0 + 1_800, kind: "lifecycle", payload: { event: "turn_ended" } },
];

const WORKER_THREAD_RECORDS: OarStreamRecord[] = [
  {
    sessionId: "oar-worker-demo",
    runEpoch: 1,
    oarSeq: 1,
    globalSeq: 1,
    at: T0,
    kind: "user",
    payload: {
      text: "请完成 WorkTrace 五处统一样式规范：移除思考行左侧 icon、解决 sparkles 撞车、规范 MCP 名称与展开卡片，并统一 traceLocale()。",
    },
  },
  {
    sessionId: "oar-worker-demo",
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: T0 + 1_500,
    kind: "assistant",
    payload: { text: "已完成五处样式统一并通过全部测试。" },
  },
  {
    sessionId: "oar-worker-demo",
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: T0 + 8_000,
    kind: "user",
    payload: {
      text: "补充一下：底部不要再留「前情提要」，并且把「来自总管的消息」方案 A 和方案 B 都截图对比。",
      origin: "coordinator",
      clientMessageId: "steer-followup-demo-1",
    },
  },
  {
    sessionId: "oar-worker-demo",
    runEpoch: 1,
    oarSeq: 4,
    globalSeq: 4,
    at: T0 + 12_000,
    kind: "user",
    payload: {
      text: "好的，顺便确认一下「记住了」的撤销按钮还能正常点。",
    },
  },
  {
    sessionId: "oar-worker-demo",
    runEpoch: 1,
    oarSeq: 5,
    globalSeq: 5,
    at: T0 + 15_000,
    kind: "assistant",
    payload: { text: "收到，已确认「记住了」撤销正常，且底部已移除「前情提要」。" },
  },
];

function CoordinatorMessageOptionB(props: { item: TraceItem; origin: TaskOrigin | null }) {
  const label = () =>
    traceText().fromConversation(props.origin?.title ?? coordinatorFallbackTitle(traceLocale()));
  return (
    <View testID="coordinator-message-option-b" class="group w-full max-w-[76%] items-end gap-1">
      <View class="w-full flex-row items-end justify-end gap-2">
        <View class="shrink-0 pb-2">
          <CairnMark size={15} tone="muted" />
        </View>
        <View
          style={{ borderCurve: "continuous" }}
          class="min-w-0 shrink max-w-full rounded-[14px] border-[0.5px] border-hairline bg-foreground/[0.045] px-3 py-2 gap-1"
        >
          <View class="flex-row items-center gap-1">
            <Text class="text-[11px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
              {label()}
            </Text>
          </View>
          <FindableText
            findKey={props.item.key}
            plain={props.item.text}
            class={`${READING} ${TEXT_SELECTION_CLASS} text-foreground/85`}
          />
        </View>
      </View>
      <MessageActions
        testID="copy-coordinator-message-b"
        text={() => props.item.text}
        label={traceText().copyMessage}
        copiedLabel={traceText().copied}
        time={formatMessageTime(props.item.at)}
        class="-mb-1 pr-1.5"
      />
    </View>
  );
}

const SCENE_LABELS: Record<SceneId, string> = {
  "thought-single": "PR5 · 单步「已思考」外露（无左侧 icon）",
  "multi-tool": "PR5 · 多步 WorkTrace（已思考 + 内置工具）",
  mcp: "PR5 · 外部 MCP 工具（GitHub / Linear · plug 图标 + 规范参数）",
  remembered: "PR5 · 「记住了」独占 sparkles + 统一展开卡片",
  "images-branch": "PR5 · 图片网格（16px + traceLocale）+ 已创建工作目录",
  "no-recap": "PR5 · 休眠 Worker 底部（已移除「前情提要」）",
  "coord-a": "PR5 · 来自 Coordinator 的消息（方案 A：左对齐消息块）",
  "coord-b": "PR5 · 来自 Coordinator 的消息（方案 B：右对齐气泡）",
};

function Harness() {
  const scene = signal<SceneId>("thought-single");
  const singleItems = () => groupOarRecords(SINGLE_THOUGHT_RECORDS, false);
  const multiItems = () => groupOarRecords(MULTI_TOOL_RECORDS, false);
  const mcpItems = () => groupOarRecords(MCP_RECORDS, false);
  const rememberedItems = () => groupOarRecords(REMEMBERED_RECORDS, false);
  const imageItems = () => groupOarRecords(IMAGES_BRANCH_RECORDS, false);
  const imageBranch = () => taskCheckoutBranch(IMAGES_BRANCH_RECORDS);
  const workerItems = () => groupOarRecords(WORKER_THREAD_RECORDS, false);
taskThreads.set({
  [WORKER_TODO.id]: {
    ...emptyTaskThread(WORKER_TODO.id),
    records: WORKER_THREAD_RECORDS,
    session: { id: "oar-worker-demo", status: "completed" } as never,
  },
});
  const scenes: SceneId[] = [
    "thought-single",
    "multi-tool",
    "mcp",
    "remembered",
    "images-branch",
    "no-recap",
    "coord-a",
    "coord-b",
  ];

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline px-5 py-2">
        <View class="min-w-0 shrink flex-row items-center gap-2">
          <View class="shrink-0">
            <CairnMark size={14} tone="muted" />
          </View>
          <Text testID="scene-title" class="shrink text-[12px] font-medium text-foreground/80" style={{ numberOfLines: 1 }}>
            {SCENE_LABELS[scene()]}
          </Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <Each of={scenes}>
            {(id) => (
              <Button
                testID={`scene-${id()}`}
                onPress={() => scene.set(id())}
                class={`rounded px-1.5 py-0.5 ${scene() === id() ? "bg-foreground/[0.1]" : "hover:bg-foreground/[0.055]"}`}
              >
                <Text class="text-[10px] font-mono text-muted-foreground">{id()}</Text>
              </Button>
            )}
          </Each>
        </View>
      </View>

      <View class="flex-1 px-8 py-6">
        <If when={scene() === "thought-single"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={singleItems()} key={(it) => it.key}>
              {(it) => <OarRecordRow item={it()} />}
            </Each>
          </View>
        </If>

        <If when={scene() === "multi-tool"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={multiItems()} key={(it) => it.key}>
              {(it) => <OarRecordRow item={it()} />}
            </Each>
          </View>
        </If>

        <If when={scene() === "mcp"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={mcpItems()} key={(it) => it.key}>
              {(it) => <OarRecordRow item={it()} />}
            </Each>
          </View>
        </If>

        <If when={scene() === "remembered"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={rememberedItems()} key={(it) => it.key}>
              {(it) => <OarRecordRow item={it()} />}
            </Each>
          </View>
        </If>

        <If when={scene() === "images-branch"}>
          <View class="w-full max-w-[680px] gap-3">
            <If when={imageBranch()}>{(branch) => <CheckoutBranchRow branch={branch()} />}</If>
            <View class="gap-1.5">
              <View class="flex-row items-center gap-1.5">
                <Icon name="image" size={16} tone="muted" />
                <Text class={`${TYPE.trace} text-muted-foreground`}>{traceText().viewedImages(2)}</Text>
              </View>
              <View testID="trace-image-grid" class="flex-row flex-wrap gap-2 pl-6 pt-0.5">
                <Each of={[IMG_1, IMG_2]} key={(p) => p}>
                  {(rawPath) => (
                    <View
                      style={{ borderCurve: "continuous", width: 120 }}
                      class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-foreground/[0.03]"
                    >
                      <Image src={localImageSrc(rawPath())} style={{ width: 120, height: 72, objectFit: "cover" }} />
                      <Text class="px-2 py-1 text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {imageFileNameOf(rawPath())}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
            <Each of={imageItems().filter((it) => it.kind !== "work")} key={(it) => it.key}>
              {(it) => <OarRecordRow item={it()} />}
            </Each>
          </View>
        </If>

        <If when={scene() === "no-recap"}>
          <View class="flex-1 rounded-[12px] border-[0.5px] border-hairline overflow-hidden bg-background">
            <TaskThreadTab todoId={WORKER_TODO.id} />
          </View>
        </If>

        <If when={scene() === "coord-a"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={workerItems()} key={(it) => it.key}>
              {(it, idx) => {
                const firstUserIdx = () => workerItems().findIndex((entry) => entry.kind === "user");
                const isFirstUser = () => it().kind === "user" && idx() === firstUserIdx();
                const isCoord = () => it().kind === "user" && (it().sender === "coordinator" || isFirstUser());
                return (
                  <View class="w-full gap-2">
                    <OarRecordRow
                      item={it()}
                      isCoordinator={isCoord()}
                      coordinatorOrigin={COORD_ORIGIN}
                      isFirstOrigin={isFirstUser()}
                    />
                    <TaskFirstRequestMeta
                      show={isFirstUser}
                      origin={() => COORD_ORIGIN}
                      branch={() => "fix/pr5-worktrace-worker-ui"}
                      hideOrigin={() => isCoord()}
                    />
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={scene() === "coord-b"}>
          <View class="w-full max-w-[680px] gap-4">
            <Each of={workerItems()} key={(it) => it.key}>
              {(it, idx) => {
                const firstUserIdx = () => workerItems().findIndex((entry) => entry.kind === "user");
                const isFirstUser = () => it().kind === "user" && idx() === firstUserIdx();
                const isCoord = () => it().kind === "user" && (it().sender === "coordinator" || isFirstUser());
                return (
                  <View class={`w-full gap-2 ${it().kind === "user" ? "items-end" : "items-start"}`}>
                    <If when={isCoord()}>
                      <CoordinatorMessageOptionB item={it()} origin={COORD_ORIGIN} />
                    </If>
                    <If when={it().kind === "user" && !isCoord()}>
                      <UserBubble text={it().text} at={it().at} findKey={it().key} />
                    </If>
                    <If when={it().kind === "assistant"}>
                      <AssistantReply text={it().text} msgId={it().key} at={it().at} />
                    </If>
                    <If when={isFirstUser()}>
                      <View class="self-start">
                        <CheckoutBranchRow branch="fix/pr5-worktrace-worker-ui" />
                      </View>
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}

mount(Harness);
