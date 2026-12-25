import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import type { HoldingUpdatesState } from "./src/api/types";
import { open } from "./test/open-app";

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
    open: () => open("./App.tsx", { platform: "macos", colorScheme: "light", width: 1280, height: 820, network }),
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
  say("a1", "assistant", "Started all 4 tasks in parallel. I will batch background updates cleanly while we chat.", 2000),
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
  say("sum-1", "assistant", "Catch-up summary: 1 done, 1 failed, 1 awaiting confirmation, and 1 still running.", 4400),
];

const BASE_TODOS = [
  todo("t1", "Audit auth routes", { phase: "done", seqNum: 1, execution: { runtime: "claude" } }),
  todo("t2", "Verify migration script", { phase: "failed", seqNum: 2, execution: { runtime: "codex" } }),
  todo("t3", "Build macOS bundle", { phase: "building", seqNum: 3, execution: { runtime: "claude" } }),
  todo("t4", "Approve schema change", { phase: "needs_input", seqNum: 4, execution: { runtime: "gemini" } }),
];

test("hides TaskGroup holding strip, surfaces held wakes in work trace and pill popover, and flushes to grouped ReportedTaskGroup cards", async () => {
  const harness = openWithHolding({
    holdingUpdates: HELD_STATE,
    messages: BASE_MESSAGES,
    flushedMessages: FLUSHED_MESSAGES,
    todos: BASE_TODOS,
    locale: "zh",
  });
  const app = await harness.open();
  await app.waitFor("holding-updates-pill");
  await app.waitFor("holding-work-trace");

  expect(app.shows("task-group-holding-bar")).toBe(false);
  expect(app.shows("task-group-holding-text")).toBe(false);
  expect(app.shows("composer-stop-btn")).toBe(false);
  expect(app.shows("holding-updates-pill-label")).toBe(true);
  await captureShot(app, "step-1-holding-quiet");

  await app.press("holding-work-trace-toggle");
  await app.waitFor("work-tool-row");
  await captureShot(app, "step-2-holding-trace-expanded");

  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-tool-card");
  await captureShot(app, "after-holding-pill-and-trace");

  await app.press("holding-updates-pill");
  await app.waitFor("holding-updates-popover");
  expect(app.shows("holding-updates-reason")).toBe(true);
  expect(app.shows("holding-updates-rule")).toBe(true);
  expect(app.shows("holding-metric-done")).toBe(true);
  expect(app.shows("holding-metric-failed")).toBe(true);
  expect(app.shows("holding-metric-working")).toBe(true);
  expect(app.shows("holding-metric-needs-you")).toBe(true);
  expect(app.shows("holding-updates-trace-list")).toBe(true);
  expect(app.shows("holding-wake-event-t1")).toBe(true);
  expect(app.shows("holding-wake-event-t2")).toBe(true);

  await app.press("holding-updates-popover-flush");
  await app.waitUntil(() => harness.getFlushCalls() === 1 && !app.shows("holding-updates-pill"));
  expect(app.shows("holding-work-trace")).toBe(false);
  expect(app.shows("task-group-holding-bar")).toBe(false);
});

test("flushed batch renders grouped ReportedTaskGroup cards with status labels and EngineMark", async () => {
  const harness = openWithHolding({
    holdingUpdates: null,
    messages: FLUSHED_MESSAGES,
    todos: BASE_TODOS,
    locale: "zh",
  });
  const app = await harness.open();
  await app.waitFor("reported-task-group");
  expect(app.shows("reported-group-label-done")).toBe(true);
  expect(app.shows("reported-group-label-failed")).toBe(true);
  expect(app.shows("reported-group-label-needs-you")).toBe(true);
  expect(app.shows("reported-group-label-working")).toBe(true);
  expect(app.shows("reported-task-agent-t1")).toBe(true);
  expect(app.shows("reported-task-agent-t2")).toBe(true);
  expect(app.shows("reported-task-agent-t3")).toBe(true);
  expect(app.shows("reported-task-agent-t4")).toBe(true);
  expect(app.shows("reported-task-t1")).toBe(true);
  expect(app.shows("reported-task-t2")).toBe(true);
  expect(app.shows("reported-task-t3")).toBe(true);
  expect(app.shows("reported-task-t4")).toBe(true);
  await captureShot(app, "after-flushed-reported-cards");
});
