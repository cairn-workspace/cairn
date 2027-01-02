import { expect, test } from "nsh/test";
import { workspaceCheckoutStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

async function shoot(app: { screenshot: (path: string) => Promise<Uint8Array> }, name: string) {
  try {
    const path = `dist/nsh-screenshots/${name}.png`;
    const picture = await app.screenshot(path);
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
}

const NOW = 1_766_900_000_000;
const DUE_AT = NOW + 15 * 60_000;
const SHOT_SENTENCE =
  "要不要派单把“PR 监听加定时兜底 + 状态真实显示”从代码层做掉（并入前面查出的第 5 条根因）？ ";

const WORKER_NOTE_1 =
  "已更新 PR #9007 正文（`Refs #8999` → `Closes #8999`）、打上 `approved` 标签并转为 Ready，正在等待 GitHub Actions 运行列表返回。";

const WORKER_NOTE_2 = [
  "已完成 [PR #9007](https://github.com/cairn-workspace/cairn/pull/9007) 的转正与入队准备，正在等待 CI 与 GitHub Merge Queue 完成合入：",
  "",
  "- **标签与状态**：已添加 `approved` 标签、将正文 `Refs #8999` 更新为 `Closes #8999` 并转为 Ready（`isDraft: false`、`mergeable: MERGEABLE`）。",
  "- **Auto-merge**：已通过 `gh pr merge 9007 --auto --squash` 开启自动合入 Merge Queue（未使用 `--admin`）。",
  "- **监听**：PR watch `EzU-pqr3joaZbZMQKE8Lr` 已生效，收到 CI 结果或合入通知后立即继续跟进。",
].join("\n");

const FAILED_WAKE = [
  "Scheduled follow-up you set earlier:",
  "",
  "等 CI 全绿并合入 main 后汇报。",
  "",
  "Failed checks on cairn-workspace/cairn#9012:",
  "- ops-tests: failure on commit 21b8e9ca8b0b",
].join("\n");

const rec = (globalSeq: number, offsetMs: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId: "ws-pr",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: NOW - 120_000 + offsetMs,
  kind,
  payload,
});

const WORKER_RECORDS = [
  rec(1, 0, "user", { text: "排查派单账号选择权重并跟进 PR #9007 合并", origin: "coordinator" }),
  rec(2, 500, "tool", workspaceCheckoutStreamPayload({
    branch: "cairn/task-9007",
    baseBranch: "main",
    cwd: "/workspace/cairn",
    status: "ok",
    reason: null,
  })),
  rec(3, 1_000, "tool", { callId: "r1", tool: "run_command", stage: "ended", result: "ok", input: { command: "git status" }, output: "clean" }),
  rec(4, 1_200, "tool", { callId: "r2", tool: "run_command", stage: "ended", result: "ok", input: { command: "gh pr view 9007" }, output: "ok" }),
  rec(5, 1_400, "tool", { callId: "r3", tool: "run_command", stage: "ended", result: "ok", input: { command: "gh pr edit 9007" }, output: "ok" }),
  rec(6, 1_600, "tool", { callId: "r4", tool: "run_command", stage: "ended", result: "ok", input: { command: "gh pr ready 9007" }, output: "ok" }),
  rec(7, 1_800, "tool", { callId: "f1", tool: "read_file", stage: "ended", result: "ok", input: { path: "README.md" }, output: "ok" }),
  rec(8, 2_000, "tool", { callId: "f2", tool: "read_file", stage: "ended", result: "ok", input: { path: "package.json" }, output: "ok" }),
  rec(9, 2_200, "tool", { callId: "f3", tool: "read_file", stage: "ended", result: "ok", input: { path: "AGENTS.md" }, output: "ok" }),
  rec(10, 2_500, "tool", { callId: "p1", tool: "exit_plan_mode", stage: "ended", result: "ok", input: {}, output: "ok" }),
  rec(11, 3_000, "assistant", { text: WORKER_NOTE_1 }),
  rec(12, 3_500, "tool", { callId: "u1", tool: "update_steps", stage: "ended", result: "ok", input: {}, output: "ok" }),
  rec(13, 4_000, "tool", { callId: "r5", tool: "run_command", stage: "ended", result: "ok", input: { command: "gh pr merge 9007 --auto --squash" }, output: "ok" }),
  rec(14, 4_500, "tool", { callId: "w1", tool: "watch", stage: "ended", result: "ok", input: { action: "create", kind: "pr", prNumber: 9007 }, output: "ok" }),
  rec(15, 5_000, "tool", { callId: "s1", tool: "schedule", stage: "ended", result: "ok", input: { durationSeconds: 300 }, output: "ok" }),
  rec(16, 6_000, "assistant", { text: WORKER_NOTE_2 }),
  rec(17, 7_000, "tool", {
    callId: "r6",
    tool: "run_command",
    stage: "ended",
    result: "ok",
    description: "检查 PR #9007 状态、CI 与 merge_group 进度",
    durationMs: 6_000,
    input: { command: "gh pr checks 9007" },
    output: "queued",
  }),
  rec(18, 13_000, "lifecycle", { event: "turn_ended" }),
  rec(19, 60_000, "user", { text: FAILED_WAKE, clientMessageId: "schedule-w-pr-1", origin: { kind: "automation", source: "schedule" } }),
  rec(20, 70_000, "assistant", { text: "少一张对比图，已补上并推送，检查重新跑起来了。" }),
  rec(21, 71_000, "lifecycle", { event: "turn_ended" }),
];

const TODOS = [
  {
    id: "t-pr-watch",
    teamId: "team-demo",
    projectId: "proj-1",
    title: "跟进 PR 9012 合并",
    spec: "Attach PR watch and wait",
    phase: "building",
    lifecycle: "running",
    waitReason: "system",
    phaseAt: NOW - 60_000,
    seqNum: 1,
    orderIndex: 0,
    latestBuildId: "ws-pr",
    oarSessionId: "ws-pr",
    lastRunAt: NOW - 60_000,
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    v: 1,
    createdBy: "u1",
    ownerId: "u1",
    sourceBuildId: null,
    sourceKind: null,
    sourceRef: null,
    output: "code",
    mode: "execute",
    owner: null,
    section: "working",
    waitingOn: {
      on: "watch",
      retryAt: null,
      watch: { id: "w-pr", kind: "pr", nextRunAt: null, prNumber: 9012, repo: "cairn-workspace/cairn", events: ["merged", "check_failed"] },
    },
  },
  {
    id: "t-timer-watch",
    teamId: "team-demo",
    projectId: "proj-1",
    title: "复查云端发布状态",
    spec: "Timer watch check",
    phase: "building",
    lifecycle: "running",
    waitReason: "system",
    phaseAt: NOW - 30_000,
    seqNum: 2,
    orderIndex: 1,
    latestBuildId: "ws-timer",
    oarSessionId: "ws-timer",
    lastRunAt: NOW - 30_000,
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    v: 1,
    createdBy: "u1",
    ownerId: "u1",
    sourceBuildId: null,
    sourceKind: null,
    sourceRef: null,
    output: "code",
    mode: "execute",
    owner: null,
    section: "working",
    waitingOn: {
      on: "watch",
      retryAt: DUE_AT,
      watch: { id: "w-timer", kind: "timer", nextRunAt: DUE_AT },
    },
  },
  {
    id: "t-active",
    teamId: "team-demo",
    projectId: "proj-1",
    title: "正常运行中的修复任务",
    spec: "Active task control",
    phase: "building",
    lifecycle: "running",
    waitReason: "none",
    phaseAt: NOW - 10_000,
    seqNum: 3,
    orderIndex: 2,
    latestBuildId: "ws-active",
    oarSessionId: "ws-active",
    lastRunAt: NOW - 10_000,
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    v: 1,
    createdBy: "u1",
    ownerId: "u1",
    sourceBuildId: null,
    sourceKind: null,
    sourceRef: null,
    output: "code",
    mode: "execute",
    owner: null,
    section: "working",
  },
];

test("renders escaped mark cleanly with hand-drawn marker and displays truthful watch task statuses", async () => {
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
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "proj-1", teamId: "team-demo", name: "cairn", archivedAt: null }],
          todos: TODOS,
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/coord-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-user-1",
              conversationId: "coord-1",
              role: "user",
              content: "这个定时轮询状态和样式帮我核对一下",
              createdAt: new Date(NOW - 90_000).toISOString(),
            },
            {
              id: "m-asst-1",
              conversationId: "coord-1",
              role: "assistant",
              content: `已确认问题根因：watch 缺少 GitHub 轮询兜底，且任务状态未投影 active watch。\n\n\\<mark>${SHOT_SENTENCE}\\</mark>`,
              createdAt: new Date(NOW - 30_000).toISOString(),
            },
            {
              id: "quick-replies-m-asst-1",
              conversationId: "coord-1",
              role: "system",
              content: JSON.stringify({
                kind: "quick_replies",
                stepId: "m-asst-1",
                replies: ["派单一起改掉", "先只修 Watch 兜底", "先看方案再决定"],
              }),
              createdAt: new Date(NOW - 29_000).toISOString(),
            },
          ],
        },
      },
      "GET *api/oar/sessions/ws-pr/records*": {
        status: 200,
        body: { records: WORKER_RECORDS, summary: {}, latestGlobalSeq: WORKER_RECORDS.length },
      },
      "GET *api/oar/sessions/ws-pr/events*": { status: 200, body: "" },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("marker");
  await app.waitFor("marker-text");
  await app.waitFor("quick-replies");
  await app.wait(450);
  const bodyText = app.texts().join(" ");
  expect(bodyText).not.toContain("<mark");
  expect(bodyText).not.toContain("</mark");
  expect(bodyText).not.toContain("\\<mark");
  expect(bodyText).toContain("PR 监听加定时兜底");
  expect(bodyText).toContain("派单一起改掉");
  expect(bodyText).toContain("先只修 Watch 兜底");
  await shoot(app, "01-mark-rendered");

  await app.waitFor("right-toggle-btn");
  await app.press("right-toggle-btn");
  await app.waitFor("right-panel");
  await app.waitFor("tasks-tab");
  await app.wait(300);

  const panelText = app.texts().join(" ");
  expect(panelText).toContain("等待 PR #9012 合并");
  expect(panelText).toContain("定时检查");
  await shoot(app, "02-watch-task-status");

  // Open the watching worker task thread and verify both live watch banner and Markdown work-trace prose.
  await app.waitFor("task-row-t-pr-watch");
  await app.press("task-row-t-pr-watch");
  await app.waitFor("task-watch-notice");
  await app.wait(300);

  if (app.shows("trace-turn")) {
    await app.press("trace-turn");
    await app.wait(350);
  }
  const threadText = app.texts().join(" ");
  expect(threadText).toContain("等待 PR #9012 合并");
  expect(threadText).not.toContain("触发后自动继续");
  // The wait that ended keeps its place and says how it ended; the wait that goes on stands below it.
  expect(threadText).toContain("PR #9012 的检查没通过");
  expect(threadText).not.toContain("Failed checks on");
  expect(app.layout("task-watch-notice")!.y).toBeGreaterThan(app.layout("text:PR #9012 的检查没通过")!.y);
  expect(threadText).toContain("已创建工作目录");
  expect(threadText).toContain("更新计划");
  expect(threadText).toContain("更新进度");
  expect(threadText).toContain("创建监听");
  expect(threadText).toContain("设置定时");
  expect(threadText).not.toContain("Working dir created");
  expect(threadText).not.toContain("exit_plan_mode");
  expect(threadText).not.toContain("update_steps");
  expect(threadText).toContain("标签与状态");
  expect(threadText).toContain("gh pr merge 9007 --auto --squash");
  expect(threadText).not.toContain("**标签与状态**");
  expect(threadText).not.toContain("`approved`");
  expect(threadText).not.toContain("[PR #9007](https://");
  await shoot(app, "03-worker-thread-markdown-and-watch");

  // Scroll the worker thread to the bottom so the Markdown bullet list and live watch banner are framed clearly.
  await app.scroll("task-thread-scroll-t-pr-watch", 1200);
  await app.wait(300);
  await shoot(app, "04-worker-thread-watch-banner");
});

test("renders rich timeline fixture cleanly alongside mark sanitization", async () => {
  const fixture = createRichTimelineFixture({ now: NOW });
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: fixture.network,
  });

  await app.waitFor("conversation-surface-main");
  const text = app.texts().join(" ");
  expect(text).toContain("Audit complete across Coordinator and Worker timeline surfaces.");
  expect(text).not.toContain("<mark");
  expect(text).not.toContain("</mark");
});
