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
  todos: unknown[];
  locale?: "zh" | "en";
  onFlush?: () => void;
}) {
  let currentHolding: HoldingUpdatesState | null = opts.holdingUpdates;
  let flushCalls = 0;
  const network: Record<string, Route> = {
    "POST *api/teams/*/presence": { status: 200, body: { ok: true, accepted: true } },
    "POST *api/teams/*/chief/threads/*/holding-updates/flush": () => {
      flushCalls += 1;
      currentHolding = null;
      opts.onFlush?.();
      return { status: 200, body: { ok: true, flushed: true } };
    },
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: opts.locale ?? "en" },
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
        messages: opts.messages,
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
    open: () => open("./App.tsx", { platform: "macos", width: 1280, height: 820, network }),
    getFlushCalls: () => flushCalls,
  };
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
};

const BASE_MESSAGES = [
  say("u1", "user", "Ship the auth audit, migration check, bundle build, and schema review in parallel.", 1000),
  say("a1", "assistant", "Started all 4 tasks in parallel. I will batch background updates cleanly while we chat.", 2000),
  made("d1", { id: "t1" }, 3000),
  made("d2", { id: "t2" }, 3100),
  made("d3", { id: "t3" }, 3200),
  made("d4", { id: "t4" }, 3300),
];

const BASE_TODOS = [
  todo("t1", "Audit auth routes", { phase: "done", seqNum: 1 }),
  todo("t2", "Verify migration script", { phase: "failed", seqNum: 2, execution: { runtime: "codex" } }),
  todo("t3", "Build macOS bundle", { phase: "building", seqNum: 3 }),
  todo("t4", "Approve schema change", { phase: "needs_input", seqNum: 4 }),
];

test("renders held-updates pill in header and calm strip under TaskGroup without locking composer", async () => {
  const harness = openWithHolding({
    holdingUpdates: HELD_STATE,
    messages: BASE_MESSAGES,
    todos: BASE_TODOS,
    locale: "en",
  });
  const app = await harness.open();
  await app.waitFor("holding-updates-pill");
  await app.waitFor("task-group-holding-bar");

  // Composer must NOT show stop button during calm holding_updates phase.
  expect(app.shows("composer-stop-btn")).toBe(false);
  expect(app.shows("holding-updates-pill-label")).toBe(true);
  expect(app.shows("task-group-holding-text")).toBe(true);

  // Open top-bar pill popover and inspect 4-group breakdown.
  await app.press("holding-updates-pill");
  await app.waitFor("holding-updates-popover");
  expect(app.shows("holding-metric-done")).toBe(true);
  expect(app.shows("holding-metric-failed")).toBe(true);
  expect(app.shows("holding-metric-working")).toBe(true);
  expect(app.shows("holding-metric-needs-you")).toBe(true);
  expect(app.shows("holding-updates-reason")).toBe(true);

  // Click Summarize now inside popover -> flushes and clears both indicators.
  await app.press("holding-updates-popover-flush");
  await app.waitUntil(() => harness.getFlushCalls() === 1 && !app.shows("holding-updates-pill"));
  expect(app.shows("task-group-holding-bar")).toBe(false);
});

test("TaskGroup inline Summarize now button flushes held updates immediately", async () => {
  const harness = openWithHolding({
    holdingUpdates: { ...HELD_STATE, reason: "away", presence: "away", flushAt: null },
    messages: BASE_MESSAGES,
    todos: BASE_TODOS,
    locale: "en",
  });
  const app = await harness.open();
  await app.waitFor("task-group-holding-flush");
  await app.press("task-group-holding-flush");
  await app.waitUntil(() => harness.getFlushCalls() === 1 && !app.shows("task-group-holding-bar"));
  expect(app.shows("holding-updates-pill")).toBe(false);
});
