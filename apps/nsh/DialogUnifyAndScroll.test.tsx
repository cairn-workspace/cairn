import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { workspaceCheckoutStreamPayload } from "../../packages/shared/src/records/stream-workspace-checkout";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "./test/assert-layout-stability";
import { createFakeTeamWs } from "./test/fake-team-ws";
import { open } from "./test/open-app";

const shoot = async (app: Awaited<ReturnType<typeof open>>, name: string) => {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/dialog-unify-${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
};

const waitLayoutHeightOver = async (
  app: Awaited<ReturnType<typeof open>>,
  testID: string,
  minPx: number,
) => {
  for (let i = 0; i < 20; i++) {
    if ((app.layout(testID)?.height ?? 0) > minPx) return;
    await app.wait(100);
  }
  expect(app.layout(testID)?.height ?? 0).toBeGreaterThan(minPx);
};

const T_BASE = new Date(2026, 11, 28, 9, 25, 0, 0).getTime();
const rec = (
  sessionId: string,
  globalSeq: number,
  kind: string,
  payload: Record<string, unknown>,
  at = T_BASE + globalSeq * 1000,
) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at,
  kind,
  payload,
});
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n: ping\n\n",
  parts: [],
  open: true,
});

const MODEL_SOURCES = {
  sources: [
    {
      provider: "anthropic",
      providerLabel: "Anthropic",
      runnable: true,
      models: [
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] },
        { id: "claude-opus-4-6", name: "Claude Opus 4.6", thinkingLevels: ["low", "high"] },
      ],
    },
    {
      provider: "openai",
      providerLabel: "OpenAI",
      runnable: true,
      models: [{ id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["medium", "high"] }],
    },
  ],
};

const TODOS = [
  {
    id: "t1",
    title: "审查 Cairn 评测系统",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 12,
    oarSessionId: "oar-t1",
    sourceRef: "chief:coord-1",
    execution: { runtime: "anthropic", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
  {
    id: "t2",
    title: "整理发布说明",
    projectId: "p1",
    section: "needs_input",
    phase: "waiting",
    seqNum: 13,
    oarSessionId: "oar-t2",
    sourceRef: "chief:coord-1",
    execution: { runtime: "openai", modelId: "gpt-5.4", machineId: "m1" },
  },
];

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "Cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: TODOS,
  machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true, capabilities: { osPlatform: "darwin" } }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: {
    threadId: "coord-1",
    chief: {
      conversationId: "coord-1",
      conversationModel: {
        choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
      },
    },
  },
  modelSources: MODEL_SOURCES,
};

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const startApp = (extra: Record<string, Route> = {}) => {
  const ws = createFakeTeamWs({
    "GET *api/oar/sessions/*/events*": sse(),
    ...extra,
  });
  return open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    locale: "zh-CN",
    clock: { time: T_BASE + 20 * 60_000 },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "先审查一下评测系统", createdAt: T_BASE },
            {
              id: "d1",
              role: "assistant",
              content: {
                kind: "toolcall",
                call: { id: "d1", name: "dispatch_task", arguments: { title: "t1" }, result: { id: "t1" }, startedAt: T_BASE + 500, endedAt: T_BASE + 800 },
              },
              createdAt: T_BASE + 800,
            },
            {
              id: "d2",
              role: "assistant",
              content: {
                kind: "toolcall",
                call: { id: "d2", name: "dispatch_task", arguments: { title: "t2" }, result: { id: "t2" }, startedAt: T_BASE + 900, endedAt: T_BASE + 1200 },
              },
              createdAt: T_BASE + 1200,
            },
            { id: "m2", role: "assistant", content: "已派发两个任务并行处理。", createdAt: T_BASE + 2000 },
          ],
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1": {
        status: 200,
        body: { id: "oar-t1", runtime: "anthropic", status: "running", queuedInputs: [] },
      },
      "GET *api/oar/sessions/oar-t2": {
        status: 200,
        body: { id: "oar-t2", runtime: "openai", status: "completed", queuedInputs: [] },
      },
      "GET *api/oar/sessions/oar-t1/model": {
        status: 200,
        body: { choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" } },
      },
      "GET *api/oar/sessions/oar-t2/model": {
        status: 200,
        body: { choice: { provider: "openai", modelId: "gpt-5.4", thinkingLevel: "medium" } },
      },
      "GET *api/oar/sessions/*/events*": sse(),
      "GET *api/conversations/*/stream*": sse(),
      ...extra,
    } as never,
  });
};

test("TaskThreadTab orders origin -> single checkout branch, keeps 用时 inside turn without stray time-divider, and hides trace-reconnecting", async () => {
  const checkoutPayload = workspaceCheckoutStreamPayload({
    branch: "cairn/task-review-eval",
    baseBranch: "main",
    cwd: "/tmp/ws/task-review-eval",
    status: "ok",
    reason: null,
  });
  const app = await startApp({
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "tool", checkoutPayload, T_BASE),
      rec("oar-t1", 2, "user", { text: "审查 Cairn 评测系统设计", origin: "coordinator" }, T_BASE + 1_000),
      rec("oar-t1", 3, "thinking", { text: "正在逐项查看评测脚本与回归防护逻辑。" }, T_BASE + 2_000),
      rec("oar-t1", 4, "tool", { callId: "c1", tool: "read_file", stage: "ended", result: "ok", input: { path: "eval/README.md" }, output: "ok" }, T_BASE + 8 * 60_000),
      rec("oar-t1", 5, "assistant", { text: "评测系统核心结论已整理完毕。" }, T_BASE + 8 * 60_000 + 2_000),
      rec("oar-t1", 6, "lifecycle", { event: "turn_ended" }, T_BASE + 8 * 60_000 + 2_500),
      rec("oar-t1", 7, "user", { text: "继续看回归防护" }, T_BASE + 9 * 60_000),
    ),
  });

  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-checkout-branch");
  await app.waitFor("评测系统核心结论已整理完毕。");
  await app.wait(300);

  const texts = app.texts();
  expect(texts.join(" ")).not.toContain("Workspace checkout");
  expect(app.count("task-checkout-branch")).toBe(1);
  expect(app.shows("trace-reconnecting")).toBe(false);
  expect(app.shows("id:task-thread-tab-t1 >> id:time-divider")).toBe(false);

  const originRect = app.layout("task-origin-link")!;
  const branchRect = app.layout("task-checkout-branch")!;
  expect(branchRect.y).toBeGreaterThan(originRect.y);

  await shoot(app, "01-task-thread-order-and-duration");
});

test("TaskThreadTab isolates selection comment and model picker between sibling tasks, and SideChatTab passes selected model to /btw", async () => {
  const mainMessages: unknown[] = [];
  const t1Inputs: unknown[] = [];
  const t1ModelPuts: unknown[] = [];
  const t2ModelPuts: unknown[] = [];
  const btwRequests: Array<{ model?: string; question?: string }> = [];
  let t1Model = { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" };
  const REPLY_T1 = "选中这段单行文字验证浮窗。";
  const SIDE_REPLY = "侧边对话选中文字验证。";

  const app = await startApp({
    "GET *api/oar/sessions/oar-t1/model": () => ({
      status: 200,
      body: { choice: t1Model },
    }),
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "user", { text: "检查任务一", origin: "coordinator" }),
      rec("oar-t1", 2, "assistant", { text: REPLY_T1 }),
    ),
    "GET *api/oar/sessions/oar-t2/records*": page(
      rec("oar-t2", 1, "user", { text: "检查任务二", origin: "coordinator" }),
      rec("oar-t2", 2, "assistant", { text: "任务二的回复内容。" }),
    ),
    "POST *api/conversations/*/messages": (req) => {
      mainMessages.push(req.body);
      return { status: 201, body: {} };
    },
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      t1Inputs.push(req.body);
      return { status: 200, body: { ok: true } };
    },
    "PUT *api/oar/sessions/oar-t1/model": (req) => {
      t1ModelPuts.push(req.body);
      const body = JSON.parse(String(req.body));
      t1Model = {
        provider: body.provider ?? "anthropic",
        modelId: body.modelId ?? "claude-opus-4-6",
        thinkingLevel: body.thinkingLevel ?? "high",
      };
      return { status: 200, body: { choice: t1Model, applied: "next_turn" } };
    },
    "PUT *api/oar/sessions/oar-t2/model": (req) => {
      t2ModelPuts.push(req.body);
      return { status: 200, body: { choice: { provider: "openai", modelId: "gpt-5.4" }, applied: "next_turn" } };
    },
    "POST *api/teams/*/chief/threads/*/btw": (req) => {
      btwRequests.push(JSON.parse(String(req.body)));
      return { status: 200, body: { ok: true, question: "q", answer: SIDE_REPLY, mode: "native", cacheSafe: true, toolsDisabled: true, persisted: false } };
    },
  });

  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-model-picker-trigger");
  await app.waitFor(`text:${REPLY_T1}`);

  // Model picker switches t1 only
  await app.press("task-model-picker-trigger");
  await app.waitFor("model-option-claude-opus-4-6");
  await app.press("model-option-claude-opus-4-6");
  await app.waitUntil(() => t1ModelPuts.length === 1, { timeout: 3000 });
  expect(t2ModelPuts.length).toBe(0);

  // Sibling t2 still shows its own model
  await app.press("started-task-t2");
  await app.waitFor("task-thread-tab-t2");
  await app.waitFor("任务二的回复内容。");
  expect(app.texts().join(" ")).toContain("GPT-5.4");
  await shoot(app, "02-sibling-task-model-isolation");

  // Back to t1 and confirm t1 kept Opus while testing selection comment overlay routes to t1 only
  await app.press("started-task-t1");
  await app.waitFor(`text:${REPLY_T1}`);
  await app.wait(300);
  expect(app.texts().join(" ")).toContain("Claude Opus 4.6");
  await app.drag(`text:${REPLY_T1}`, { x: -80 });
  await app.waitFor("task-thread-selection-comment-input", { timeout: 5000 });
  await shoot(app, "03-task-thread-selection-overlay");
  await app.type("task-thread-selection-comment-input", "针对这句话追问");
  await app.press("task-thread-selection-comment-send");
  await app.waitUntil(() => t1Inputs.length === 1, { timeout: 3000 });
  expect(String(t1Inputs[0])).toContain("针对这句话追问");
  expect(mainMessages.length).toBe(0);

  // SideChatTab model picker passes selected model override to /btw and supports selection comment
  await app.type("composer-input", "/side-chat");
  await app.press("composer-send-btn");
  await app.waitFor("side-chat-model-picker-trigger");
  await app.press("side-chat-model-picker-trigger");
  await app.waitFor("model-provider-openai");
  await app.press("model-provider-openai");
  await app.waitFor("model-option-gpt-5.4");
  await app.press("model-option-gpt-5.4");
  await app.type("side-chat-composer-input", "测试侧边对话模型透传");
  await app.press("side-chat-send-btn");
  await app.waitUntil(() => btwRequests.length === 1, { timeout: 3000 });
  expect(btwRequests[0]?.model).toBe("gpt-5.4");
  await app.waitFor(`text:${SIDE_REPLY}`);
  await shoot(app, "04-side-chat-model-picker");
  await app.wait(250);
  await app.drag(`text:${SIDE_REPLY}`, { x: -80 });
  await app.waitFor("side-chat-selection-comment-input", { timeout: 5000 });
  await app.type("side-chat-selection-comment-input", "插问追问");
  await app.press("side-chat-selection-comment-send");
  await app.waitUntil(() => btwRequests.length === 2, { timeout: 3000 });
  expect(btwRequests[1]?.question).toContain("插问追问");
  expect(btwRequests[1]?.model).toBe("gpt-5.4");
  expect(mainMessages.length).toBe(0);
});

test("TaskThreadTab follows bottom during long Worker reply without jumping to reply top, holds upward scroll, and auto-loads earlier records", async () => {
  let failOnce = true;
  const longParagraphs = Array.from(
    { length: 40 },
    (_, i) => `长回复第 ${i + 1} 段：这里有充足的内容用来验证底跟随与向上滚动保持。`,
  ).join("\n\n");

  const app = await startApp({
    "GET *api/oar/sessions/oar-t1/records*": (req) => {
      const before = new URL(req.url).searchParams.get("beforeSeq");
      if (before) {
        if (failOnce) {
          failOnce = false;
          return { status: 500, body: { error: "history temporarily unavailable" } };
        }
        return {
          ...page(
            rec("oar-t1", 1, "user", { text: "最初的历史提问", origin: "coordinator" }),
            rec("oar-t1", 2, "assistant", { text: "最初的历史回答。" }),
          ),
          delay: 1500,
        };
      }
      return page(
        rec("oar-t1", 3, "user", { text: "请详细审查", origin: "coordinator" }),
        rec("oar-t1", 4, "thinking", { text: "先逐个分析模块依赖和边界条件，确认没有遗漏回归点。" }),
        rec("oar-t1", 5, "assistant", { text: longParagraphs }),
        rec("oar-t1", 6, "lifecycle", { event: "turn_ended" }),
      );
    },
  });

  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  const lastParaText = "长回复第 40 段：这里有充足的内容用来验证底跟随与向上滚动保持。";
  await app.waitFor(`text:${lastParaText}`);
  await app.wait(350);

  expect(app.shows("load-earlier-records")).toBe(false);
  expect(app.shows("scroll-to-latest")).toBe(false);

  const lastParaRect = app.layout(`text:${lastParaText}`);
  const tabRect = app.layout("task-thread-tab-t1")!;
  if (lastParaRect) {
    expect(lastParaRect.y + lastParaRect.height).toBeLessThanOrEqual(tabRect.y + tabRect.height);
  }
  await shoot(app, "05-worker-long-reply-bottom-follow");

  await app.scroll("task-thread-scroll-t1", -2000);
  await app.wait(250);
  expect(app.shows("scroll-to-latest")).toBe(true);

  // Toggle thinking row with zero vertical layout shift on trigger
  await app.press("trace-turn").catch(() => undefined);
  if (app.shows("work-thought-row")) {
    await app.scroll("task-thread-scroll-t1", -2000);
    await app.wait(200);
    const before = captureLayoutSnapshot(app, { siblingTestIds: ["work-thought-row"] });
    await app.press("work-thought-row");
    await app.waitFor("work-thought-text");
    await app.wait(250);
    const after = captureLayoutSnapshot(app, { siblingTestIds: ["work-thought-row"] });
    assertZeroLayoutShift(before, after, 1);
    await shoot(app, "06-thinking-expanded-zero-shift");
  }

  // Auto-load error -> retry -> pending -> loaded (already near top!)
  await app.waitFor("earlier-records-error", { timeout: 5000 });
  await shoot(app, "07-auto-load-error");
  await app.press("earlier-records-error-retry");
  await app.waitFor("earlier-records-loading", { timeout: 5000 });
  await shoot(app, "08-auto-load-pending");
  await app.waitFor("最初的历史提问", { timeout: 5000 });
  await shoot(app, "08b-auto-load-loaded");
  expect(app.shows("load-earlier-records")).toBe(false);
});

test("Coordinator clicking active thinking row keeps zero layout shift on trigger", async () => {
  const filler = Array.from({ length: 14 }, (_, i) => ({
    id: `hist-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `主管历史对话第 ${i + 1} 条，用来让页面产生足够滚动高度以检验展开思考中不跳动。`,
    createdAt: T_BASE - (20 - i) * 10_000,
  }));
  const app = await startApp({
    "GET *api/conversations/*/messages*": {
      status: 200,
      body: { messages: filler },
    },
    "GET *api/oar/sessions?kind=*": {
      status: 200,
      body: {
        sessions: [
          {
            id: "coord-oar-1",
            kind: "coordinator",
            parentChiefThreadId: "coord-1",
            runtime: "anthropic",
            status: "running",
          },
        ],
      },
    },
    "GET *api/oar/sessions/coord-oar-1/records*": page(
      rec("coord-oar-1", 1, "user", { text: "帮我检查思考中布局稳定性" }, T_BASE + 1000),
      rec("coord-oar-1", 2, "thinking", { text: "先检查历史记录和当前滚动锚定状态，确保展开思考细节时触发行原地不动。" }, T_BASE + 2000),
      rec("coord-oar-1", 3, "tool", { callId: "c1", tool: "read_file", stage: "started", input: { path: "apps/nsh/src/components/WorkTrace.tsx" } }, T_BASE + 3000),
    ),
  });
  await app.waitFor("trace-group", { timeout: 5000 });
  await app.press("trace-group");
  await app.waitFor("work-thought-row", { timeout: 5000 });
  await app.wait(300);
  const before = captureLayoutSnapshot(app, { siblingTestIds: ["work-thought-row"] });
  await app.press("work-thought-row");
  await app.waitFor("work-thought-text");
  await app.wait(250);
  const after = captureLayoutSnapshot(app, { siblingTestIds: ["work-thought-row"] });
  assertZeroLayoutShift(before, after, 1);
  await shoot(app, "11-coordinator-thinking-zero-shift");
});

test("main, task, and side-chat composers collapse back immediately on send before a slow network response finishes", async () => {
  let mainPosts = 0;
  let taskPosts = 0;
  let btwPosts = 0;
  const multiLine = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行长消息内容用于撑高输入框`).join("\n");

  const app = await startApp({
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "user", { text: "初始消息", origin: "coordinator" }),
      rec("oar-t1", 2, "assistant", { text: "收到。" }),
    ),
    "POST *api/conversations/*/messages": () => {
      mainPosts += 1;
      return {
        status: 201,
        delay: 700,
        body: { message: { id: "m-new", role: "user", content: multiLine, createdAt: T_BASE + 10_000 } },
      };
    },
    "POST *api/oar/sessions/oar-t1/input": () => {
      taskPosts += 1;
      return { status: 200, delay: 700, body: { ok: true } };
    },
    "POST *api/teams/*/chief/threads/*/btw": () => {
      btwPosts += 1;
      return {
        status: 200,
        delay: 700,
        body: { ok: true, question: "q", answer: "side reply", mode: "native", cacheSafe: true, toolsDisabled: true, persisted: false },
      };
    },
  });

  await app.waitFor("composer-input");
  const mainIdleH = app.layout("composer-bar")!.height;
  await app.type("composer-input", "第 1 行长消息内容用于撑高输入框");
  for (let i = 2; i <= 8; i++) {
    await app.keyboard.press("shift+enter");
    await app.type("composer-input", `第 ${i} 行长消息内容用于撑高输入框`);
  }
  await waitLayoutHeightOver(app, "composer-bar", 120);
  await shoot(app, "09-main-composer-expanded");
  await app.press("composer-send-btn");
  await app.wait(100);
  expect(mainPosts).toBe(1);
  const mainAfterSendH = app.layout("composer-bar")!.height;
  expect(mainAfterSendH).toBeLessThanOrEqual(mainIdleH + 4);
  await shoot(app, "10-main-composer-reset-inflight");

  // Task composer immediate reset
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-composer-input");
  const taskIdleH = app.layout("task-thread-composer-bar")!.height;
  await app.type("task-thread-composer-input", "第 1 行子对话框长消息用于撑高输入框");
  for (let i = 2; i <= 8; i++) {
    await app.keyboard.press("shift+enter");
    await app.type("task-thread-composer-input", `第 ${i} 行子对话框长消息用于撑高输入框`);
  }
  await waitLayoutHeightOver(app, "task-thread-composer-bar", 120);
  await app.press("task-thread-send-btn");
  await app.wait(100);
  expect(taskPosts).toBe(1);
  const taskAfterSendH = app.layout("task-thread-composer-bar")!.height;
  expect(taskAfterSendH).toBeLessThanOrEqual(taskIdleH + 4);

  // Side chat composer immediate reset
  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-option-side-chat");
  await app.press("new-tab-option-side-chat");
  await app.waitFor("side-chat-composer-input");
  const sideIdleH = app.layout("side-chat-composer-bar")!.height;
  await app.type("side-chat-composer-input", "第 1 行插问长消息用于撑高输入框");
  for (let i = 2; i <= 8; i++) {
    await app.keyboard.press("shift+enter");
    await app.type("side-chat-composer-input", `第 ${i} 行插问长消息用于撑高输入框`);
  }
  await waitLayoutHeightOver(app, "side-chat-composer-bar", 120);
  await app.press("side-chat-send-btn");
  await app.wait(100);
  expect(btwPosts).toBe(1);
  const sideAfterSendH = app.layout("side-chat-composer-bar")!.height;
  expect(sideAfterSendH).toBeLessThanOrEqual(sideIdleH + 4);
});

test("main composer clears quote chip and collapses immediately in-flight on send", async () => {
  let posts = 0;
  const app = await startApp({
    "GET *api/conversations/*/messages*": {
      status: 200,
      body: {
        messages: [
          { id: "m1", role: "user", content: "先看一下状态", createdAt: T_BASE },
          { id: "m2", role: "assistant", content: "这是需要引用的回复内容。", createdAt: T_BASE + 1000 },
        ],
      },
    },
    "POST *api/conversations/*/messages": () => {
      posts += 1;
      return {
        status: 201,
        delay: 1500,
        body: { message: { id: "m-quote", role: "user", content: "追问", createdAt: T_BASE + 5000 } },
      };
    },
  });

  await app.waitFor("composer-input");
  const idleH = app.layout("composer-bar")!.height;
  await app.waitFor("这是需要引用的回复内容。");
  await app.rightClick("text:这是需要引用的回复内容。");
  await app.waitUntil(() => app.menu() !== null, { timeout: 4000 });
  await app.chooseMenuItem("引用追问");
  await app.waitUntil(() => app.menu() === null, { timeout: 4000 });
  await app.waitFor("composer-quote", { timeout: 4000 });
  await app.type("composer-input", "第一行补充说明");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "第二行补充说明");
  await waitLayoutHeightOver(app, "composer-bar", idleH + 40);
  await app.press("composer-send-btn");
  await app.wait(120);
  expect(posts).toBe(1);
  expect(app.shows("composer-quote")).toBe(false);
  expect(app.layout("composer-bar")!.height).toBeLessThanOrEqual(idleH + 4);
  await shoot(app, "12-quote-inflight-reset");
});
