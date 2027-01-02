import { expect, test, type StubResponse } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import {
  hasMoreEarlierRecords,
  resolveInitialEarlierCursor,
  resolveNextEarlierCursor,
} from "../../src/lib/record-stream";
import { createTranscriptScrollState, shouldAutoLoadEarlier } from "../../src/lib/transcript-follow";
import { createTranscriptScroller, isFarFromLatestScroll } from "../../src/lib/transcript-pane";
import { extractChangedFiles, mergeChangedFilesWithPaths } from "../../src/lib/turn-summary";
import { describeTool, groupOarRecords, taskReceiptChangedFiles } from "../../src/lib/work-trace";
import {
  deriveWorkTraceDisclosure,
  reactivateWorkTrace,
  toggleWorkTraceTurn,
} from "../../src/lib/work-trace-disclosure";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

const NOW = 1_790_000_000_000;

const rec = (
  sessionId: string,
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
  runEpoch = 1,
): OarStreamRecord => ({
  sessionId,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: NOW + globalSeq * 1_000,
  kind,
  payload,
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("earlier cursor honors server nextBeforeSeq:null even when first visible globalSeq > 1 and isolates sibling workers", () => {
  const recA = [rec("sA", 5, "assistant", { text: "tail A" })];
  const recB = [rec("sB", 20, "assistant", { text: "tail B" })];

  const initA = resolveInitialEarlierCursor(recA, null);
  const initB = resolveInitialEarlierCursor(recB, 20);
  expect(initA).toEqual({ nextBeforeSeq: null, exhausted: true });
  expect(hasMoreEarlierRecords(recA, initA.nextBeforeSeq, initA.exhausted)).toBe(false);
  expect(initB).toEqual({ nextBeforeSeq: 20, exhausted: false });
  expect(hasMoreEarlierRecords(recB, initB.nextBeforeSeq, initB.exhausted)).toBe(true);

  const stalled = resolveNextEarlierCursor({
    requestedBeforeSeq: 20,
    prevRecords: recB,
    pageRecords: [rec("sB", 20, "assistant", { text: "same" })],
    serverNextBeforeSeq: 20,
  });
  expect(stalled.exhausted).toBe(true);
  expect(stalled.nextBeforeSeq).toBeNull();

  // Sibling A remains untouched
  expect(hasMoreEarlierRecords(recA, initA.nextBeforeSeq, initA.exhausted)).toBe(false);
});

test("scroll auto-load fires once per upward gesture, never loops on inertia, and passes seeded interleaving", () => {
  expect(
    shouldAutoLoadEarlier({
      hasEarlier: true,
      loading: false,
      hasError: false,
      offsetY: 0,
      moved: 0,
      settling: false,
      contentHeight: 2000,
      viewportHeight: 600,
    }),
  ).toBe(false);

  const ctrlA = createTranscriptScrollState("bottom");
  const ctrlB = createTranscriptScrollState("bottom");
  ctrlA.noteViewportHeight(600);
  ctrlA.noteContentHeight(2000);
  ctrlB.noteViewportHeight(600);
  ctrlB.noteContentHeight(2000);
  const bBefore = ctrlB.snapshot();

  const fire = (offsetY: number) =>
    ctrlA.onScroll({
      offsetY,
      viewportHeight: 600,
      contentHeight: 2000,
      farFromLatest: true,
      hasEarlier: true,
      earlierLoading: false,
      earlierError: false,
      running: false,
    }).triggerAutoLoad;

  expect(fire(400)).toBe(false);
  expect(fire(90)).toBe(true);
  ctrlA.beginEarlierPrepend();
  // 10 consecutive inertia events at top while loading / after empty prepend must not re-fire
  for (const y of [80, 70, 60, 50, 40, 30, 20, 10, 5, 0]) {
    expect(fire(y)).toBe(false);
  }
  ctrlA.notifyEarlierPrepended(0);
  for (const y of [20, 10, 5, 0]) {
    expect(fire(y)).toBe(false);
  }
  expect(ctrlB.snapshot()).toEqual(bBefore);

  // Deterministic seeded interleaving
  const rand = mulberry32(20261231);
  let loadsInFlight = 0;
  let offsetY = 500;
  for (let i = 0; i < 200; i += 1) {
    const r = rand();
    if (r < 0.45) {
      offsetY = Math.max(0, offsetY + Math.round((rand() - 0.6) * 180));
      const triggered = fire(offsetY);
      if (triggered) {
        expect(loadsInFlight).toBe(0);
        loadsInFlight = 1;
        ctrlA.beginEarlierPrepend();
      }
    } else if (r < 0.65 && loadsInFlight > 0) {
      if (rand() < 0.5) {
        ctrlA.notifyEarlierPrepended(5);
        ctrlA.consumeEarlierPrepend(2600);
      } else {
        ctrlA.notifyEarlierPrepended(0);
      }
      loadsInFlight = 0;
    } else if (r < 0.8) {
      ctrlA.onUserScrollUp();
    } else {
      ctrlA.cancelEarlierPrepend();
      loadsInFlight = 0;
    }
    expect(loadsInFlight <= 1).toBe(true);
  }
});

test("groupOarRecords deduplicates repeated workspace_checkout events for the same branch across epochs", () => {
  const records = [
    rec("s1", 1, "tool", { type: "workspace_checkout", output: { status: "ok", branch: "cairn/task-demo", baseBranch: "main", cwd: "/repo", reason: null } }, 1),
    rec("s1", 2, "user", { text: "Start task" }, 1),
    rec("s1", 3, "tool", { toolCallId: "t1", name: "read_repo_file", status: "completed", input: { path: "README.md" }, output: "hi" }, 1),
    rec("s1", 4, "assistant", { text: "Round 1 done" }, 1),
    rec("s1", 5, "tool", { type: "workspace_checkout", output: { status: "ok", branch: "cairn/task-demo", baseBranch: "main", cwd: "/repo", reason: null } }, 2),
    rec("s1", 6, "assistant", { text: "Round 2 done" }, 2),
  ];
  const grouped = groupOarRecords(records, false);
  const checkoutSteps = grouped.flatMap((item) =>
    item.kind === "work"
      ? (item.steps ?? []).filter((step) => step.title === "Working dir created")
      : [],
  );
  expect(checkoutSteps).toHaveLength(1);
  expect(checkoutSteps[0]?.command).toBe("cairn/task-demo");
});

test("taskReceiptChangedFiles and mergeChangedFilesWithPaths fill missing edited files without duplicating existing diffs", () => {
  const records = [
    rec("s1", 1, "tool", {
      type: "git_receipt",
      output: {
        branch: "cairn/task-demo",
        headSha: "a".repeat(40),
        ahead: 1,
        files: ["apps/nsh/src/a.ts", "./apps/nsh/src/b.ts"],
        pushed: true,
        reason: null,
      },
    }),
  ];
  const extracted = extractChangedFiles([
    {
      key: "e1",
      kind: "tool",
      title: "Edit",
      tool: "edit",
      command: "apps/nsh/src/a.ts",
      input: "apps/nsh/src/a.ts\n- old\n+ new",
      detail: "ok",
    },
  ]);
  const merged = mergeChangedFilesWithPaths(extracted, taskReceiptChangedFiles(records));
  expect(merged.map((f) => f.path)).toEqual(["apps/nsh/src/a.ts", "apps/nsh/src/b.ts"]);
  expect(merged[0]?.additions).toBe(1);
  expect(merged[0]?.deletions).toBe(1);
  expect(merged[1]?.diffLines).toEqual([]);
});

test("account popover aligns 4 quota columns and shows full label instead of blank reset slot", async () => {
  const future5h = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const future7d = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [
            {
              id: "m1",
              name: "Mac",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                arch: "arm64",
                accounts: {
                  antigravity: {
                    activeAccountId: "a1",
                    accounts: [
                      {
                        id: "a1",
                        label: "xmon579@gmail.com",
                        identity: "xmon579@gmail.com",
                        plan: "Google AI Pro",
                        state: "signed-in",
                        usage: {
                          updatedAt: Date.now(),
                          windows: [
                            { id: "gemini-5h", scope: { kind: "models", name: "Gemini models" }, durationMs: 18_000_000, usedPercent: 0, resetsAt: future5h },
                            { id: "gemini-weekly", scope: { kind: "models", name: "Gemini models" }, durationMs: 604_800_000, usedPercent: 27.7, resetsAt: future7d },
                            { id: "3p-5h", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 18_000_000, usedPercent: 0 },
                            { id: "3p-weekly", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 604_800_000, usedPercent: 40.1, resetsAt: future7d },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-option-m1");
  await app.press("place-option-m1");
  await app.waitFor("account-quota-value-0-a1");
  await app.wait(150);

  const v0 = app.layout("account-quota-value-0-a1")!;
  const v2 = app.layout("account-quota-value-2-a1")!;
  expect(Math.abs(v0.x - v2.x)).toBeLessThanOrEqual(1);
  expect(app.texts().join(" ")).toContain("满额");
  expect(app.texts().join(" ")).not.toContain("macOS arm64");
  expect(app.texts().join(" ")).not.toContain("空闲");
});

test("skills section removes blank gap between global instructions and Cairn skills and opens native secondary detail page", async () => {
  const longDesc = "Drive a native GUI app (macOS, Windows, Linux) via the cua-driver CLI or MCP server; snapshot its accessibility tree, act through snapshot-bound element tokens, native menu paths, exact window geometry, or pixel coordinates, and verify from fresh state.";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          skills: [{ id: "sk-1", name: "cua-driver", description: longDesc, enabled: true }],
        },
      },
      "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] },
      "GET *api/teams/team-demo/skills/sk-1/file": {
        status: 200,
        body: { content: "# cua-driver\nNative GUI driver" },
      },
      "DELETE *api/teams/team-demo/skills/sk-1": {
        status: 500,
        body: { error: "archive failed" },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("text:Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("instructions-edit");
  await app.waitFor("skills-group-cairn");
  await app.wait(100);

  const editBox = app.layout("instructions-edit")!;
  const groupBox = app.layout("skills-group-cairn")!;
  const gap = groupBox.y - (editBox.y + editBox.height);
  expect(gap).toBeLessThanOrEqual(48);

  await app.press("skill-row-sk-1");
  await app.waitFor("skill-detail-back");
  expect(app.shows("skill-detail-toggle-sk-1")).toBe(true);
  expect(app.shows("skill-reader")).toBe(true);
  await app.waitFor("skill-copy-all-sk-1");
  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["skill-copy-name-sk-1", "skill-detail-toggle-sk-1"],
      actionButtonTestIds: ["skill-archive-sk-1"],
    },
    async () => {
      await app.press("skill-archive-sk-1");
      await app.waitFor("skills-action-error");
    },
  );
  await app.press("skill-detail-back");
  await app.waitFor("skill-row-sk-1");
});

test("Round 3: settings subpages deduplicate parent label into top-bar breadcrumb and receipt card aligns full width without empty pending answer boxes", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "code", color: "teal", baseBranch: "main" }],
          todos: [],
          machines: [
            { id: "m1", name: "Mac", kind: "local", online: true, capabilities: { osPlatform: "darwin", arch: "arm64", accounts: {} } },
          ],
          skills: [{ id: "sk-1", name: "cua-driver", description: "Drive native GUI.", enabled: true }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] },
      "GET *api/teams/team-demo/skills/*/file": { status: 200, body: { content: "# cua-driver" } },
      "GET *api/teams/team-demo/projects/*/archived": { status: 200, body: [] },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "ask-r3-pending",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-r3-pending",
                status: "pending",
                answers: null,
                questions: [
                  {
                    header: "Q1",
                    question: "是否移除空回答灰框？",
                    options: [
                      { label: "移除", description: "保留顶部状态标签", recommended: true },
                      { label: "保留" },
                    ],
                  },
                ],
                attachments: [{ attachmentId: "spec-1", key: "k/spec.html", label: "release-spec.html", ext: "html" }],
              }),
              createdAt: NOW,
            },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("question-panel");
  await app.waitFor("question-receipt-ask-r3-pending");
  const receiptBox = app.layout("question-receipt-ask-r3-pending")!;
  const panelBox = app.layout("question-panel")!;
  expect(receiptBox.width).toBeGreaterThanOrEqual(panelBox.width - 84);
  expect(
    Math.abs((receiptBox.x - panelBox.x) - ((panelBox.x + panelBox.width) - (receiptBox.x + receiptBox.width))),
  ).toBeLessThanOrEqual(2);
  expect(app.shows("question-receipt-answer-box")).toBe(false);
  expect(app.shows("question-receipt-card-attachments")).toBe(false);

  // Settings -> Skills detail: parent "技能" only appears once in the right pane (inside TopBar breadcrumb), not repeated below.
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("skill-row-sk-1");
  await app.press("skill-row-sk-1");
  await app.waitFor("skill-detail-back");
  const skillBackLayout = app.layout("skill-detail-back")!;
  const skillTitleLayout = app.layout("settings-title")!;
  expect(Math.abs(skillBackLayout.y - skillTitleLayout.y)).toBeLessThanOrEqual(12);
  expect(app.texts().filter((txt) => txt === "技能")).toHaveLength(2); // 1 sidebar + 1 topbar breadcrumb
  expect(app.texts()).toContain("/");
  await app.press("settings-history-back");
  await app.waitFor("skill-row-sk-1");

  // Settings -> Machines detail: breadcrumb in TopBar too.
  await app.press("settings-nav-machines");
  await app.waitFor("inspect-m1");
  await app.press("inspect-m1");
  await app.waitFor("machine-detail-back");
  expect(Math.abs(app.layout("machine-detail-back")!.y - app.layout("settings-title")!.y)).toBeLessThanOrEqual(12);
  await app.press("machine-detail-back");
  await app.waitFor("inspect-m1");
});

test("SideChatTab mounts unified ComposerPlusMenu with MCP connector and dragging UserBubble opens SelectionCommentOverlay", async () => {
  const USER_TEXT = "这是我自己发出的一条非常长的消息，用来确认拖动选中我的时候不会弹出针对这段话提问浮窗";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: USER_TEXT },
            { id: "a1", role: "assistant", content: "收到，已处理完成。" },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": sse(),
    },
  });
  await app.waitFor(`text:${USER_TEXT}`);
  await app.drag(`text:${USER_TEXT}`, { x: 100 });
  await app.waitUntil(() => app.shows("selection-comment"));
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows("selection-comment"));

  // Open side chat tab via /side-chat command
  await app.type("composer-input", "/side-chat hello");
  await app.keyboard.press("enter");
  await app.waitFor("side-chat-plus-btn");
  await app.press("side-chat-plus-btn");
  await app.waitFor("side-chat-plus-popover");
  expect(app.shows("composer-action-mcp")).toBe(true);
});

test("Item 13: WorkTrace strips leading blank lines, preserves settled turns across wakeups, translates plan tools, and keeps userExpanded", () => {
  // 1. Leading blank lines stripped and turn_ended assistant is NOT absorbed into subsequent wakeup work group
  const records: OarStreamRecord[] = [
    rec("s1", 1, "user", { text: "修一下失败用例" }),
    rec("s1", 2, "tool", { callId: "t1", name: "read_file", stage: "ended", result: "ok", input: { path: "a.ts" } }),
    rec("s1", 3, "assistant", { text: "\n\n已完成 `TurnSummaryCards.tsx` 第一轮检查。" }),
    rec("s1", 4, "lifecycle", { event: "turn_ended" }),
    rec("s1", 5, "tool", { callId: "t2", name: "run_command", stage: "ended", status: "failed", exitCode: 1, durationMs: 13_000, input: { command: "pnpm test" } }),
    rec("s1", 6, "assistant", { text: "\n\n正在检查唯一失败用例。" }),
    rec("s1", 7, "lifecycle", { event: "turn_ended" }),
  ];
  const grouped = groupOarRecords(records, false);
  expect(grouped.map((r) => r.kind)).toEqual(["user", "work", "assistant", "work", "assistant"]);
  const firstReply = grouped[2]!;
  expect(firstReply.text.startsWith("\n")).toBe(false);
  expect(firstReply.text).toBe("已完成 `TurnSummaryCards.tsx` 第一轮检查。");
  expect(grouped[1]!.state).toBeUndefined();
  expect(grouped[3]!.state).toBeUndefined();
  expect(grouped[4]!.text).toBe("正在检查唯一失败用例。");

  // 2. Plan & orchestration tool names translate to human-friendly Chinese/English labels
  expect(describeTool("exit_plan_mode").title).toBe("Update Plan");
  expect(describeTool("enter_plan_mode").title).toBe("Update Plan");
  expect(describeTool("update_steps").title).toBe("Update Steps");
  expect(describeTool("manage_task").title).toBe("Check Background Task");
  expect(describeTool("schedule").title).toBe("Set Schedule");
  expect(describeTool("exit_plan_mode").title).not.toContain("exit_plan_mode");

  // 3. reactivateWorkTrace preserves manual userExpanded across wakeup -> settle
  const expanded = toggleWorkTraceTurn(false);
  expect(expanded.userExpanded).toBe(true);
  const afterReactivate = reactivateWorkTrace(expanded);
  expect(afterReactivate.userExpanded).toBe(true);
  const afterSettle = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    afterReactivate,
  );
  expect(afterSettle.open).toBe(true);
});

test("Round 2: AskUser keeps prev/next replies & shared HTML attachment, hides Worker system prompt leak, and fuses FilesChangedCard copy into header", async () => {
  const workerQa = [
    "The owner answered the question that paused this work.",
    "- 胶囊形态: 底部胶囊是否统一悬浮展开？",
    "  Answer: 统一悬浮展开",
    "- 技能页: 是否改用二级菜单？",
    "  Answer: 用原生二级菜单",
    "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.",
  ].join("\n");
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "Cairn" }],
          todos: [
            {
              id: "t-r2",
              title: "Round 2 验收任务",
              projectId: "p1",
              section: "working",
              phase: "building",
              oarSessionId: "oar-r2",
              sourceRef: "chief:c1",
            },
          ],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Main" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "ask-r2-multi",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-r2-multi",
                status: "pending",
                answers: null,
                todoId: "t-r2",
                origin: { kind: "worker", todoId: "t-r2", title: "Round 2 验收任务" },
                questions: [
                  {
                    header: "方案一",
                    question: "确认交互稿？",
                    options: [{ label: "通过", recommended: true }, { label: "微调" }],
                    attachments: [{ attachmentId: "att-p1", key: "k/p1.html", label: "proto-1.html", ext: "html" }],
                  },
                  {
                    header: "方案二",
                    question: "是否保留快捷键？",
                    options: [{ label: "保留" }, { label: "移除" }],
                  },
                ],
                attachments: [
                  { attachmentId: "att-p1", key: "k/p1.html", label: "proto-1.html", ext: "html" },
                  { attachmentId: "att-shared", key: "k/shared.html", label: "shared-report.html", ext: "html" },
                ],
              }),
              createdAt: NOW,
            },
          ],
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-r2/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-r2", 1, "user", { text: workerQa }),
            rec("oar-r2", 2, "tool", {
              callId: "ed-1",
              name: "edit_file",
              stage: "ended",
              result: "ok",
              input: { path: "apps/nsh/src/TurnSummaryCards.tsx", old_string: "const a = 1;", new_string: "const a = 2;" },
            }),
            rec("oar-r2", 3, "assistant", { text: "已完成修改。" }),
            rec("oar-r2", 4, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 4,
        },
      },
      "GET *api/oar/sessions/oar-r2/events*": sse(),
    },
  });

  await app.waitFor("question-panel");
  expect(app.shows("question-card-attachments")).toBe(false);
  expect(app.shows("question-receipt-card-attachments")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("相关文件");
  expect(app.shows("id:question-text >> question-attachment-att-shared")).toBe(true);

  // One shared composer shell: Tab silently tucks AskUser into a right-aligned glass mini-pill with zero bottom hint bar.
  expect(app.shows("composer-mode-hint")).toBe(false);
  await app.waitFor("question-attach-btn");
  await app.type("question-input", "Q1 草稿");
  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  expect(app.value("composer-input") ?? "").toBe("");
  const tuckedBox = app.layout("question-panel")!;
  const composerBarBox = app.layout("composer-bar")!;
  expect(tuckedBox.width).toBeLessThan(composerBarBox.width * 0.65);
  expect(Math.abs((tuckedBox.x + tuckedBox.width) - (composerBarBox.x + composerBarBox.width))).toBeLessThanOrEqual(4);
  await app.type("composer-input", "主对话草稿");
  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  expect(app.value("question-input")).toBe("Q1 草稿");
  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  expect(app.value("composer-input")).toBe("主对话草稿");
  await app.keyboard.press("tab");
  await app.waitFor("question-input");

  await app.press("question-option-1");
  await app.waitUntil(() => app.shows("2 / 2"));
  // Shared HTML attachment stays inline inside Q2's question text too!
  expect(app.shows("id:question-text >> question-attachment-att-shared")).toBe(true);

  await app.press("question-prev");
  await app.waitUntil(() => app.shows("1 / 2"));
  expect(app.shows("question-option-picked-1")).toBe(true);

  // Open Worker thread and confirm system prompt envelope is hidden behind WorkerQuestionAnswerReceipt,
  // which defaults expanded with structured Chinese labels and collapses/re-expands cleanly on click.
  await app.press("question-open-task");
  await app.waitFor("worker-question-receipt");
  expect(app.count("coordinator-briefing-indicator")).toBe(0);
  const workerExpandedInitialBox = app.layout("worker-question-receipt")!;
  expect(workerExpandedInitialBox.height).toBeGreaterThanOrEqual(140);
  const workerTexts = app.texts().join("\n");
  expect(workerTexts).not.toContain("The owner answered the question that paused this work.");
  expect(workerTexts).not.toContain("Use that answer and resume");
  expect(workerTexts).toContain("提问");
  expect(workerTexts).toContain("答复");
  expect(workerTexts).toContain("统一悬浮展开");
  expect(workerTexts).toContain("用原生二级菜单");
  await app.press("worker-question-receipt-toggle");
  await app.wait(260);
  const workerCollapsedBox = app.layout("worker-question-receipt")!;
  expect(workerCollapsedBox.height).toBeLessThanOrEqual(56);
  expect(app.shows("question-receipt-summary")).toBe(true);
  await app.press("worker-question-receipt-toggle");
  await app.wait(260);
  const workerReExpandedBox = app.layout("worker-question-receipt")!;
  expect(workerReExpandedBox.height).toBeGreaterThanOrEqual(140);

  // Confirm fused FilesChangedCard places copy button cleanly on the file row header, above the diff.
  await app.waitFor("files-changed-trigger");
  await app.press("files-changed-trigger");
  await app.waitFor("files-changed-row-TurnSummaryCards.tsx");
  await app.press("files-changed-row-TurnSummaryCards.tsx");
  await app.waitFor("files-changed-diff-TurnSummaryCards.tsx");
  const rowBox = app.layout("files-changed-row-TurnSummaryCards.tsx")!;
  const copyBox = app.layout("files-changed-copy-TurnSummaryCards.tsx")!;
  const diffBox = app.layout("files-changed-diff-TurnSummaryCards.tsx")!;
  expect(Math.abs(copyBox.y - rowBox.y)).toBeLessThanOrEqual(10);
  expect(copyBox.y + copyBox.height).toBeLessThanOrEqual(diffBox.y + 4);
});

test("isFarFromLatestScroll uses compact threshold and updates farFromLatest when unpinned content grows", () => {
  expect(isFarFromLatestScroll({ offset: 2000, viewport: 800, content: 2800 })).toBe(false);
  expect(isFarFromLatestScroll({ offset: 1952, viewport: 800, content: 2800 })).toBe(false);
  expect(isFarFromLatestScroll({ offset: 1900, viewport: 800, content: 2800 })).toBe(false);
  expect(isFarFromLatestScroll({ offset: 1740, viewport: 800, content: 2800 })).toBe(true);

  let far = false;
  const ctrl = createTranscriptScrollState("bottom");
  const scroller = createTranscriptScroller({
    ctrl,
    farFromLatest: { set: (v) => { far = v; } },
    getScrollRef: () => undefined,
    getReplyView: () => undefined,
    getViewportHeight: () => 800,
    scrollMeta: () => ({ hasEarlier: false, earlierLoading: false, earlierError: false, running: true }),
  });

  scroller.onScroll({
    offset: { x: 0, y: 1200 },
    size: { width: 420, height: 800 },
    contentSize: { width: 420, height: 2000 },
  } as never);
  expect(far).toBe(false);

  ctrl.onTraceHold();
  scroller.onSpacerLayout(2260);
  expect(far).toBe(true);
});

test("Worker TaskThreadTab shows shared scroll-to-latest button after scrolling up less than one viewport", async () => {
  const longText = Array.from(
    { length: 22 },
    (_, i) => `Worker 长回复段落 ${i + 1}：验证不足一整屏上滑也会出现与总管一致的直达最底部按钮。`,
  ).join("\n\n");

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [
            {
              id: "t-scroll",
              title: "Worker 回到底部验收",
              projectId: null,
              section: "working",
              phase: "done",
              seqNum: 12,
              oarSessionId: "oar-scroll",
            },
          ],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/t-scroll": {
        status: 200,
        body: { id: "t-scroll", title: "Worker 回到底部验收", spec: "验收", oarSessionId: "oar-scroll" },
      },
      "GET *api/oar/sessions/oar-scroll/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-scroll", 1, "user", { text: "请输出长回复用于验证回到底部按钮。" }),
            rec("oar-scroll", 2, "assistant", { text: longText }),
            rec("oar-scroll", 3, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 3,
          nextBeforeSeq: null,
        },
      },
      "GET *api/oar/sessions/oar-scroll/events*": sse(),
    },
  });

  await app.waitFor("worker-row-t-scroll");
  await app.press("worker-row-t-scroll");
  await app.waitFor("task-thread-scroll-t-scroll");
  await app.waitFor("text:Worker 长回复段落 22：验证不足一整屏上滑也会出现与总管一致的直达最底部按钮。");
  await app.wait(320);
  expect(app.shows("scroll-to-latest")).toBe(false);

  await app.scroll("task-thread-scroll-t-scroll", -350);
  await app.waitFor("scroll-to-latest");
  await app.press("scroll-to-latest");
  await app.waitUntil(() => !app.shows("scroll-to-latest"));
});
