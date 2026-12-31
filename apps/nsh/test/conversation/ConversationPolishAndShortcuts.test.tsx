import { expect, type OpenOptions, type StubResponse, test } from "nsh/test";
import { workspaceCheckoutStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { renderForwardedSteerText } from "../../../../packages/shared/src/protocol/task-request";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { createTranscriptScrollState } from "../../src/lib/transcript-follow";
import {
  markActiveShortcutTarget,
  registerShortcutTarget,
  resetShortcutTargets,
  resolveActiveShortcutTarget,
  type WindowShortcutTarget,
} from "../../src/lib/window-shortcuts";
import { groupOarRecords, hasCheckoutWorkStep, WORKSPACE_CHECKOUT_STEP_TITLE } from "../../src/lib/work-trace";
import {
  activateRightTab,
  activeRightTabId,
  openNewTab,
  rightOpen,
  rightTabs,
  visitedRightTabIds,
} from "../../src/store/app-store";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const T0 = 1_798_270_000_000;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const rec = (
  sessionId: string,
  globalSeq: number,
  kind: string,
  payload: Record<string, unknown>,
  at = T0 + globalSeq * 1_000,
) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at,
  kind,
  payload,
});

test("B1: successful workspace_checkout emits git-branch step inside work turn and hides outside CheckoutBranchRow", async () => {
  const checkoutPayload = workspaceCheckoutStreamPayload({
    branch: "cairn/task-b1-inside",
    baseBranch: "main",
    cwd: "/tmp/ws/task-b1",
    status: "ok",
    reason: null,
  });
  const records = [
    rec("oar-b1", 1, "tool", checkoutPayload, T0),
    rec("oar-b1", 2, "user", { text: "检查 B1 工作目录归并", origin: "coordinator" }, T0 + 1_000),
    rec(
      "oar-b1",
      3,
      "tool",
      { callId: "c1", tool: "read_file", stage: "ended", result: "ok", input: { path: "README.md" }, output: "ok" },
      T0 + 2_000,
    ),
    rec(
      "oar-b1",
      4,
      "tool",
      { callId: "c2", tool: "bash", stage: "ended", result: "ok", input: { command: "git status" }, output: "clean" },
      T0 + 4_000,
    ),
    rec("oar-b1", 5, "assistant", { text: "工作目录已在用时内部展示。" }, T0 + 6_000),
    rec("oar-b1", 6, "lifecycle", { event: "turn_ended" }, T0 + 6_500),
  ];

  const grouped = groupOarRecords(records as never, false);
  expect(hasCheckoutWorkStep(grouped)).toBe(true);
  const workItem = grouped.find((item) => item.kind === "work");
  expect(workItem?.steps?.[0]?.title).toBe(WORKSPACE_CHECKOUT_STEP_TITLE);
  expect(workItem?.steps?.[0]?.icon).toBe("git-branch");
  expect(workItem?.steps?.[0]?.command).toBe("cairn/task-b1-inside");

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos: [
            {
              id: "t-b1",
              title: "B1 验证任务",
              projectId: "p1",
              section: "working",
              phase: "sleeping",
              sourceRef: "chief:chief-1",
              oarSessionId: "oar-b1",
            },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-b1/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 6 },
      },
      "GET *api/oar/sessions/oar-b1/events*": sse(),
    },
  });

  await app.waitFor("worker-row-t-b1");
  await app.press("worker-row-t-b1");
  await app.waitFor("工作目录已在用时内部展示。");

  // Standalone CheckoutBranchRow outside 用时 is omitted when represented inside groupedOar work turns.
  expect(app.shows("task-checkout-branch")).toBe(false);
  // StepCountBadge (`trace-group-count`) is removed from tool pills.
  await app.press("trace-turn");
  await app.wait(150);
  expect(app.shows("trace-group-count")).toBe(false);
  const allTexts = app.texts().join("\n");
  expect(allTexts).toContain("已创建工作目录");
  expect(allTexts).toContain("cairn/task-b1-inside");
});

test("B2/B3/B4: coordinator briefing fuses origin link with collapse toggle, and timestamp is clickable to copy", async () => {
  const longNote = [
    "第一行背景说明：确认右侧面板与消息气泡样式一致。",
    "第二行约束：不要触碰 composer 锁定文件。",
    "第三行细节：合并来自 cairn 链接到总管附注头部右侧。",
    "第四行细节：超长附注提供展开与收起切换按钮。",
    "第五行隐藏内容：默认折叠时需点击展开才能看到这一行。",
  ].join("\n");

  const records = [
    rec(
      "oar-b2",
      1,
      "user",
      {
        origin: "coordinator",
        text: renderForwardedSteerText({
          ownerMessages: ["只带来源不带附注的第一条消息"],
        }),
      },
      T0 + 1_000,
    ),
    rec("oar-b2", 2, "assistant", { text: "收到第一条消息。" }, T0 + 2_000),
    rec(
      "oar-b2",
      3,
      "user",
      {
        origin: "coordinator",
        clientMessageId: "steer-followup-b2-1",
        text: renderForwardedSteerText({
          ownerMessages: ["请同时整理总管附注与时间戳复制"],
          coordinatorNote: longNote,
        }),
      },
      T0 + 5_000,
    ),
    rec("oar-b2", 4, "assistant", { text: "已完成总管附注融合与时间戳复制。" }, T0 + 8_000),
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos: [
            {
              id: "t-b2",
              title: "B2/B3/B4 任务",
              projectId: "p1",
              section: "working",
              phase: "sleeping",
              sourceRef: "chief:chief-1",
              oarSessionId: "oar-b2",
            },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "cairn" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-b2/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 4 },
      },
      "GET *api/oar/sessions/oar-b2/events*": sse(),
    },
  });

  await app.waitFor("worker-row-t-b2");
  await app.press("worker-row-t-b2");
  await app.waitFor("coordinator-briefing-block");

  // Origin fused into coordinator-briefing-block (no duplicate origin link for the briefing message).
  expect(app.count("coordinator-briefing-block")).toBe(1);
  expect(app.shows("id:coordinator-briefing-block >> coordinator-message-origin")).toBe(true);
  expect(app.count("coordinator-message-origin")).toBe(1);
  // First message without briefing still shows origin link in compact footer alongside copy & time.
  expect(app.count("task-origin-link")).toBe(1);

  // Long briefing (>4 lines) starts collapsed and expands on toggle press.
  expect(app.shows("coordinator-briefing-toggle")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("第五行隐藏内容");
  await app.press("coordinator-briefing-toggle");
  await app.waitUntil(() => app.texts().join("\n").includes("第五行隐藏内容"));

  // B4: clickable timestamp copies formatted timestamp to clipboard.
  expect(app.shows("copy-reply-time")).toBe(true);
  await app.press("copy-reply-time >> nth=0");
  await app.waitUntil(() => /\d{2}:\d{2}$/.test(app.clipboard() ?? ""));
});

test("B7: long QuestionPanel constrains body inside scrollable maxHeight and stays below y=0", async () => {
  const manyOptions = Array.from({ length: 12 }, (_, idx) => ({
    label: `选项 ${idx + 1}`,
    description: `这是一段较长的选项描述，用来验证选项列表超出高度上限时在卡片内部滚动而不会顶出窗口顶部（第 ${idx + 1} 项）。`,
  }));
  const longQuestion = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 段需求确认：请核对本轮长问题卡片的滚动容器上限与底部操作栏固定效果。`).join("\n");

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "ask-long",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-long",
                status: "pending",
                answers: null,
                questions: [
                  {
                    header: "长问题",
                    question: longQuestion,
                    command: "pnpm --filter @cairn/nsh exec nsh check && pnpm test",
                    options: manyOptions,
                  },
                ],
              }),
              createdAt: 1,
            },
          ],
        },
      },
    },
  });

  await app.waitFor("question-panel");
  await app.waitFor("question-body-scroll");
  await app.wait(250);

  const panelRect = app.layout("question-panel");
  const scrollRect = app.layout("question-body-scroll");
  expect(panelRect && scrollRect).toBeTruthy();
  expect(panelRect!.y).toBeGreaterThanOrEqual(0);
  expect(scrollRect!.height).toBeLessThanOrEqual(342);
  expect(app.shows("question-collapse")).toBe(true);
  expect(app.shows("question-answer")).toBe(true);
});

test("B8: prependAnchor survives earlierLoading spinner mount and compensates in inner-spacer coordinates", () => {
  const ctrl = createTranscriptScrollState("bottom");

  // Scroll event reports ScrollView contentSize (1080), while inner spacer measures 1000.
  ctrl.noteViewportHeight(600);
  ctrl.noteContentHeight(1000);
  ctrl.onScroll({
    offsetY: 40,
    viewportHeight: 600,
    contentHeight: 1080,
    farFromLatest: true,
    hasEarlier: true,
    earlierLoading: false,
    earlierError: false,
    running: false,
  });

  const anchor = ctrl.beginEarlierPrepend();
  expect(anchor.prevOffsetY).toBe(40);
  // Uses measuredContentHeight (1000), matching consumeEarlierPrepend's inner-spacer coordinate space!
  expect(anchor.prevContentHeight).toBe(1000);
  expect(anchor.ready).toBe(false);

  // Mounting earlierLoading spinner adds 36px — must NOT consume prependAnchor!
  expect(ctrl.consumeEarlierPrepend(1036)).toBeNull();
  expect(ctrl.snapshot().prependAnchor).not.toBeNull();

  // Once actual records prepend, notifyEarlierPrepended unlocks compensation.
  ctrl.notifyEarlierPrepended(12);
  expect(ctrl.snapshot().prependAnchor?.ready).toBe(true);
  const nextY = ctrl.consumeEarlierPrepend(1620);
  expect(nextY).toBe(40 + (1620 - 1000));
  expect(ctrl.snapshot().prependAnchor).toBeNull();

  // Zero added records clears anchor without scrolling.
  ctrl.beginEarlierPrepend();
  ctrl.notifyEarlierPrepended(0);
  expect(ctrl.snapshot().prependAnchor).toBeNull();
  expect(ctrl.consumeEarlierPrepend(2000)).toBeNull();
});

test("B11: openNewTab always inserts a new tab for multi-tab Cmd+T", () => {
  rightTabs.set([{ id: "tab-tasks", kind: "tasks", title: "Tasks" }]);
  activeRightTabId.set("tab-tasks");
  rightOpen.set(true);
  visitedRightTabIds.set(new Set(["tab-tasks"]));

  openNewTab();
  const firstNewId = activeRightTabId();
  expect(rightTabs().filter((tab) => tab.kind === "new-tab")).toHaveLength(1);

  openNewTab();
  const secondNewId = activeRightTabId();
  expect(rightTabs().filter((tab) => tab.kind === "new-tab")).toHaveLength(2);
  expect(secondNewId).not.toBe(firstNewId);
});

test("B13: SideChat focus routing prioritizes side-chat when unfocused, respects Main explicit focus, and scopes QuestionPanel arrows", async () => {
  resetShortcutTargets();
  let mainFocused = false;
  const mk = (
    id: string,
    kind: WindowShortcutTarget["kind"],
    focused: () => boolean = () => false,
  ): WindowShortcutTarget => ({
    id,
    kind,
    isOverlayOpen: () => false,
    hasTextSelection: () => false,
    isComposerFocused: focused,
    focusComposer: () => {},
    appendText: () => {},
    activeQuestion: () => null,
  });

  const uMain = registerShortcutTarget(mk("conversation", "conversation", () => mainFocused));
  const uSide = registerShortcutTarget(mk("side-chat:chief", "side-chat"));

  // Unfocused with no explicit interaction: conversation (parent) stays primary instead of registration-order hijack by side-chat.
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");

  // Explicit focus on Main stays Main.
  mainFocused = true;
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");
  mainFocused = false;
  markActiveShortcutTarget("conversation");
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");

  // Activating side-chat tab syncs shortcut target back to side-chat.
  rightTabs.set([
    { id: "tab-tasks", kind: "tasks", title: "Tasks" },
    { id: "tab-side", kind: "side-chat", title: "Side Chat", sideChatScope: "chief" },
  ]);
  rightOpen.set(true);
  activateRightTab("tab-side");
  expect(resolveActiveShortcutTarget()?.id).toBe("side-chat:chief");

  uSide();
  uMain();
  resetShortcutTargets();

  // Full app test: Main QuestionPanel arrows do NOT hijack Up/Down when SideChatTab is active!
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex", locale: "zh" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": {
      status: 200,
      body: {
        messages: [
          {
            id: "ask-scope",
            role: "assistant",
            content: JSON.stringify({
              kind: "ask_user_question",
              requestId: "ask-scope",
              status: "pending",
              answers: null,
              questions: [
                {
                  header: "确认",
                  question: "选择执行策略",
                  options: [
                    { label: "方案 A", recommended: true, description: "推荐的默认执行策略" },
                    { label: "方案 B", description: "备选执行策略" },
                  ],
                },
              ],
            }),
            createdAt: 1,
          },
        ],
      },
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.accessibility("question-option-1")?.selected).toBe(true);
  expect(app.accessibility("question-option-2")?.selected).toBe(false);

  // Open right panel -> open SideChat tab.
  await app.press("right-toggle-btn");
  await app.waitFor("right-newtab-btn");
  await app.press("right-newtab-btn");
  await app.waitFor("right-newtab-option-side-chat");
  await app.press("right-newtab-option-side-chat");
  await app.waitFor("side-chat-tab");
  await app.type("side-chat-composer-input", "侧边追问");
  await app.wait(80);

  // Pressing Down while typing in SideChat must NOT move Main QuestionPanel's option highlight.
  await app.keyboard.press("down");
  await app.wait(100);
  expect(app.accessibility("question-option-1")?.selected).toBe(true);
  expect(app.accessibility("question-option-2")?.selected).toBe(false);
});

test("B1/B2/B4: richTimelineFixture renders ConversationOarTranscript and WorkTrace cleanly", async () => {
  const fixture = createRichTimelineFixture();
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: { ...fixture.network },
  });

  await app.waitFor("conversation-surface-main");
  await app.waitFor("Queued steer bar and AskUserQuestion approval card are active in the Worker timeline.");
  expect(app.shows("conversation-surface-main")).toBe(true);

  await app.press("worker-row-t1");
  await app.waitFor("conversation-surface-drawer");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
  expect(app.shows("conversation-surface-drawer")).toBe(true);
  expect(app.shows("trace-group-count")).toBe(false);
});
