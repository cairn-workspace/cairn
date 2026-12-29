import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import type { HoldingUpdatesState } from "../../src/api/types";
import { setLocale, t } from "../../src/i18n";
import { open } from "../open-app";

const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id,
  title,
  projectId: "p1",
  section: "working",
  phase: "building",
  seqNum: 1,
  oarSessionId: `oar-${id}`,
  execution: { runtime: "claude" },
  ...over,
});

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });

const made = (id: string, result: unknown, at: number) =>
  say(
    id,
    "assistant",
    {
      kind: "toolcall",
      call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at },
    },
    at,
  );

const page: StubResponse = { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } };
const sse: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

type Route = StubResponse | ((req: StubRequest) => StubResponse);

function openWithHolding(opts: {
  holdingUpdates: HoldingUpdatesState | null;
  messages: unknown[];
  flushedMessages?: unknown[];
  todos: unknown[];
  locale?: "zh" | "en";
  onFlush?: () => void;
}) {
  let currentHolding: HoldingUpdatesState | null = opts.holdingUpdates;
  let currentMessages: unknown[] = opts.messages;
  let flushCalls = 0;
  const network: Record<string, Route> = {
    "POST *api/teams/*/presence": { status: 200, body: { ok: true, accepted: true } },
    "POST *api/teams/*/chief/threads/*/holding-updates/flush": () => {
      flushCalls += 1;
      currentHolding = null;
      if (opts.flushedMessages) currentMessages = opts.flushedMessages;
      opts.onFlush?.();
      return { status: 200, body: { ok: true, flushed: true } };
    },
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: opts.locale ?? "zh" },
        projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
        todos: opts.todos,
        machines: [],
        chiefThreads: [
          {
            id: "coord-1",
            title: "Coordinator",
            activeRun: currentHolding ? { phase: "holding_updates" } : null,
            holdingUpdates: currentHolding,
          },
        ],
        coordinatorChief: { threadId: "coord-1", chief: {} },
      },
    }),
    "GET *api/conversations/*": () => ({
      status: 200,
      body: {
        messages: currentMessages,
        activeRun: currentHolding ? { phase: "holding_updates" } : null,
        holdingUpdates: currentHolding,
      },
    }),
    "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/records*": page,
    "GET *api/oar/sessions/*/events*": sse,
  };
  return {
    open: () => open("../../App.tsx", { platform: "macos", colorScheme: "light", width: 1280, height: 920, network }),
    getFlushCalls: () => flushCalls,
  };
}

async function captureShot(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  try {
    await app.screenshot(`dist/nsh-screenshots/${name}.png`);
  } catch {
  }
}

const HELD_STATE: HoldingUpdatesState = {
  heldCount: 2,
  todoIds: ["t1", "t2"],
  doneCount: 1,
  failedCount: 1,
  stillWorkingCount: 1,
  needsYouCount: 1,
  reason: "active_chat",
  heldSince: 1_760_000_000_000,
  flushAt: 1_760_000_060_000,
  presence: "active",
  presenceRule: "rule3_user_message",
  events: [
    {
      todoId: "t1",
      title: "Audit auth routes",
      status: "completed",
      detail: "All auth route tests passed.",
      receivedAt: 1_760_000_010_000,
    },
    {
      todoId: "t2",
      title: "Verify migration script",
      status: "failed",
      detail: "Column type mismatch on users.role.",
      receivedAt: 1_760_000_018_000,
    },
  ],
};

const BASE_MESSAGES = [
  say("u1", "user", "Ship the auth audit, migration check, bundle build, and schema review in parallel.", 1000),
  say("a1", "assistant", "Started all 4 tasks in parallel.", 2000),
  made("d1", { id: "t1" }, 3000),
  made("d2", { id: "t2" }, 3100),
  made("d3", { id: "t3" }, 3200),
  made("d4", { id: "t4" }, 3300),
];

const FLUSHED_MESSAGES = [
  ...BASE_MESSAGES,
  say("rep-1", "system", { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "Audit auth routes", line: "All auth route tests passed." }, 4000),
  say("rep-2", "system", { kind: "thread-report", todoId: "t2", phase: "failed", seqNum: 2, title: "Verify migration script", line: "Column type mismatch on users.role." }, 4100),
  say("rep-3", "system", { kind: "thread-report", todoId: "t4", phase: "needs-you", seqNum: 4, title: "Approve schema change", line: "Waiting for your confirmation." }, 4200),
  say("rep-4", "system", { kind: "thread-report", todoId: "t3", phase: "working", seqNum: 3, title: "Build macOS bundle", line: "Running cargo release." }, 4300),
  say(
    "sum-1",
    "assistant",
    "<mark>Needs you: [Approve schema change](todo:t4).</mark>\nFailed: [Verify migration script](todo:t2).\nDone: [Audit auth routes](todo:t1).\nStill working: [Build macOS bundle](todo:t3).",
    4400,
  ),
];

const BASE_TODOS = [
  todo("t1", "Audit auth routes", { phase: "done", seqNum: 1, execution: { runtime: "claude" } }),
  todo("t2", "Verify migration script", { phase: "failed", seqNum: 2, execution: { runtime: "codex" } }),
  todo("t3", "Build macOS bundle", { phase: "building", seqNum: 3, execution: { runtime: "claude" } }),
  todo("t4", "Approve schema change", { phase: "needs_input", seqNum: 4, execution: { runtime: "gemini" } }),
];

test("renders quiet holding trace without top-right pill and flushes into inline mention chips inside assistant reply", async () => {
  const harness = openWithHolding({
    holdingUpdates: HELD_STATE,
    messages: BASE_MESSAGES,
    flushedMessages: FLUSHED_MESSAGES,
    todos: BASE_TODOS,
    locale: "zh",
  });
  const app = await harness.open();
  await app.waitFor("task-group");
  await app.waitFor("holding-work-trace");

  expect(app.shows("holding-updates-pill")).toBe(false);
  expect(app.shows("holding-updates-pill-label")).toBe(false);
  expect(app.shows("task-group-holding-bar")).toBe(false);
  expect(app.shows("composer-stop-btn")).toBe(false);
  expect(app.shows("started-task-t1")).toBe(true);
  expect(app.shows("started-task-t2")).toBe(true);
  expect(app.shows("started-task-t3")).toBe(true);
  expect(app.shows("started-task-t4")).toBe(true);

  const quietTexts = app.texts();
  expect(quietTexts).toContain("已暂存 2 条进展");
  expect(quietTexts.some((line) => line.includes("后台进展"))).toBe(false);

  const taskGroupBox = app.layout("task-group")!;
  const holdingTraceBox = app.layout("holding-work-trace")!;
  expect(holdingTraceBox.y).toBeGreaterThan(taskGroupBox.y + taskGroupBox.height + 20);
  await captureShot(app, "step-1-holding-quiet");

  await app.press("holding-work-trace-toggle");
  await app.waitFor("holding-work-trace-rule");
  await app.waitFor("holding-work-trace-flush");
  await app.waitFor("work-tool-row");

  const expandedTexts = app.texts();
  expect(expandedTexts).toContain("对话中暂存 · 1 分钟后汇总");
  expect(expandedTexts).toContain("立即汇总");
  expect(expandedTexts).toContain("Audit auth routes · 已完成");
  expect(expandedTexts).toContain("Verify migration script");
  expect(expandedTexts.some((line) => line.includes("Verify migration script · 失败"))).toBe(false);
  await captureShot(app, "step-2-holding-trace-expanded");

  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-tool-card");
  expect(app.texts()).toContain("Column type mismatch on users.role.");
  await captureShot(app, "step-3-wake-detail");

  await app.press("holding-work-trace-flush");
  await app.waitUntil(() => harness.getFlushCalls() === 1 && !app.shows("holding-work-trace"));
  await app.waitFor("open-mention-t4");

  expect(app.shows("holding-updates-pill")).toBe(false);
  expect(app.shows("task-group")).toBe(true);
  expect(app.shows("started-task-t1")).toBe(true);
  expect(app.shows("started-task-t2")).toBe(true);
  expect(app.shows("started-task-t3")).toBe(true);
  expect(app.shows("started-task-t4")).toBe(true);
  expect(app.shows("reported-task-group")).toBe(false);

  expect(app.shows("open-mention-t1")).toBe(true);
  expect(app.shows("open-mention-t2")).toBe(true);
  expect(app.shows("open-mention-t3")).toBe(true);
  expect(app.shows("open-mention-t4")).toBe(true);

  const flushedTaskGroupBox = app.layout("task-group")!;
  const replyChipBox = app.layout("open-mention-t4")!;
  expect(replyChipBox.y).toBeGreaterThan(flushedTaskGroupBox.y + flushedTaskGroupBox.height + 10);
  await captureShot(app, "step-4-flushed-inline-chips");
});

test("renders compact single-row chip strip when thread reports arrive without a following reply", async () => {
  const harness = openWithHolding({
    holdingUpdates: null,
    messages: [
      ...BASE_MESSAGES,
      say("rep-1", "system", { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "Audit auth routes", line: "All auth route tests passed." }, 4000),
      say("rep-2", "system", { kind: "thread-report", todoId: "t2", phase: "failed", seqNum: 2, title: "Verify migration script", line: "Column type mismatch on users.role." }, 4100),
    ],
    todos: BASE_TODOS,
    locale: "zh",
  });
  const app = await harness.open();
  await app.waitFor("reported-task-group");
  expect(app.shows("reported-task-t1")).toBe(true);
  expect(app.shows("reported-task-t2")).toBe(true);
  const stripBox = app.layout("reported-task-group")!;
  expect(stripBox.height).toBeLessThan(40);
});

test("English locale uses concise held trace copy and flush trigger", () => {
  setLocale("en-US");
  try {
    expect(t("holdingUpdates.traceLabel", { count: 2 })).toBe("2 updates held");
    expect(t("holdingUpdates.traceLabelOne")).toBe("1 update held");
    expect(t("holdingUpdates.reason.active_chat")).toBe("Held during active chat · 1m window");
    expect(t("holdingUpdates.flushNow")).toBe("Flush now");
    expect(t("holdingUpdates.status.done")).toBe("Done");
  } finally {
    setLocale("zh-CN");
  }
});
