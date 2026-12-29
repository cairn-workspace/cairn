import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(
    id,
    "assistant",
    { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } },
    at,
  );
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1_790_000_000_000 + globalSeq * 1000,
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
  body: ": open\n\n",
  open: true,
});

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported") &&
      !msg.includes("No such file or directory")
    ) {
      throw err;
    }
  }
}

const TODOS = [
  {
    id: "t-sleep",
    title: "Fix OAuth login redirect",
    projectId: "p1",
    section: "needs_input",
    phase: "needs_input",
    seqNum: 42,
    oarSessionId: "oar-sleep",
    hasChanges: true,
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
  {
    id: "t-active",
    title: "Migrate billing webhook retries",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 43,
    oarSessionId: "oar-active",
    execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
  },
];

const COORD_MESSAGES = [
  say("m1", "user", "Track the OAuth redirect fix and webhook migration.", 1_790_000_001_000),
  say("m2", "assistant", "Both tasks are tracked. OAuth login redirect is paused waiting for your review.", 1_790_000_002_000),
  made("d1", { id: "t-sleep" }, 1_790_000_003_000),
  made("d2", { id: "t-active" }, 1_790_000_004_000),
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const start = (extraNetwork: Record<string, Route> = {}) => {
  setLocale("en-US");
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: TODOS,
          machines: [{ id: "m1", name: "Studio Mac", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-sleep": {
        status: 200,
        body: { session: { id: "oar-sleep", runtime: "claude", status: "disposed", queuedInputs: [] } },
      },
      "GET *api/oar/sessions/oar-active": {
        status: 200,
        body: { session: { id: "oar-active", runtime: "codex", status: "active", queuedInputs: [] } },
      },
      "GET *api/oar/sessions/oar-sleep/records*": page(
        rec("oar-sleep", 1, "user", { text: "Preserve the returnTo query parameter after OAuth login." }),
        rec("oar-sleep", 2, "assistant", {
          text: "Fixed returnTo preservation in routes/auth.ts and added regression tests. Ready for your review before merging.",
        }),
      ),
      "GET *api/oar/sessions/oar-active/records*": page(
        rec("oar-active", 1, "user", { text: "Add idempotency keys to billing webhook retries." }),
        rec("oar-active", 2, "assistant", { text: "Updating webhook retry handler and running test suite." }),
      ),
      "GET *api/oar/sessions/*/events*": sse(),
      "GET *api/todos/t-sleep/recap": {
        status: 200,
        body: {
          todoId: "t-sleep",
          sleeping: true,
          sessionStatus: "disposed",
          phase: "needs_input",
          summary:
            "Fix OAuth login redirect: Worker is idle-evicted and waiting for your review — Fixed returnTo preservation in routes/auth.ts. Next: review the changes or send a follow-up.",
          goal: "Fix OAuth login redirect",
          state: "Worker is idle-evicted and waiting for your review",
          nextStep: "Next: review the changes or send a follow-up.",
          wordCount: 27,
          source: "oar_records",
          cached: false,
          updatedAt: 1_790_000_005_000,
        },
      },
      "GET *api/todos/t-active/recap": {
        status: 200,
        body: {
          todoId: "t-active",
          sleeping: false,
          sessionStatus: "active",
          phase: "building",
          summary: "Migrate billing webhook retries: In progress. Next: monitor progress or send /side-chat.",
          goal: "Migrate billing webhook retries",
          state: "In progress",
          nextStep: "Next: monitor progress or send /side-chat.",
          wordCount: 13,
          source: "oar_records",
          cached: false,
          updatedAt: 1_790_000_005_000,
        },
      },
      ...extraNetwork,
    },
  });
};

test("TaskThreadTab omits bottom Recap banner and renders unified + composer with task model picker and zero legacy task-account pill", async () => {
  const app = await start();
  await app.waitFor("started-task-t-sleep");

  await app.press("started-task-t-sleep");
  await app.waitFor("task-thread-tab-t-sleep");
  await app.waitFor("task-thread-composer-bar");
  await app.waitFor("task-thread-menu-btn");
  await app.waitFor("task-model-picker-trigger");

  const allTexts = app.texts();
  const texts = allTexts.join(" ");
  expect(app.shows("task-recap-banner-t-sleep")).toBe(false);
  expect(app.shows("task-recap-badge")).toBe(false);
  expect(texts).not.toContain("Sleeping");
  expect(texts).not.toContain("Evicted");
  expect(texts).not.toContain("已休眠");
  expect(app.shows("task-model-picker-trigger")).toBe(true);
  expect(app.shows("task-account-trigger")).toBe(false);

  const composerBox = app.layout("task-thread-composer-bar")!;
  const menuBox = app.layout("task-thread-menu-btn")!;
  expect(menuBox.x - composerBox.x).toBeLessThan(24);

  await new Promise((r) => setTimeout(r, 350));
  await maybeShoot(app, "after-recap-and-unified-composer");

  await app.press("started-task-t-active");
  await app.waitFor("task-thread-tab-t-active");
  await app.waitFor("Updating webhook retry handler and running test suite.");
  expect(app.shows("task-recap-banner-t-active")).toBe(false);
});

test("/side-chat in ConversationPane opens RightPanel side-chat tab, supports multi-turn Q&A without redundant sub-header row, and never mutates main transcript", async () => {
  const normalMessages: unknown[] = [];
  const btwRequests: unknown[] = [];
  let turnCount = 0;
  const app = await start({
    "POST *api/teams/*/chief/threads/*/messages": (req) => {
      normalMessages.push(req.body);
      return { status: 201, body: {} };
    },
    "POST *api/teams/*/chief/threads": (req) => {
      normalMessages.push(req.body);
      return { status: 201, body: {} };
    },
    "POST *api/teams/*/chief/threads/*/btw": (req) => {
      btwRequests.push(req.body);
      turnCount += 1;
      if (turnCount === 1) {
        return {
          status: 200,
          body: {
            ok: true,
            question: "Which file owns OAuth callback parsing?",
            answer: "The OAuth callback parser lives in `apps/server/src/routes/auth.ts` (read-only cache-safe check).",
            mode: "native",
            cacheSafe: true,
            toolsDisabled: true,
            persisted: false,
            runtime: "claude",
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          question: "Does it validate relative redirect paths?",
          answer: "Yes — `sanitizeReturnTo` rejects absolute URLs and protocol-relative prefixes.",
          mode: "native",
          cacheSafe: true,
          toolsDisabled: true,
          persisted: false,
          runtime: "claude",
        },
      };
    },
  });

  await app.waitFor("composer-input");
  await app.type("composer-input", "/side-chat Which file owns OAuth callback parsing?");
  await app.press("composer-send-btn");

  await app.waitFor("side-chat-tab");
  await app.waitFor("right-pill-side-chat");
  await app.waitFor("side-chat-composer-bar");
  await app.waitUntil(() => app.texts().join(" ").includes("apps/server/src/routes/auth.ts"));
  const sideTexts = app.texts();
  expect(app.shows("side-chat-mode-badge")).toBe(false);
  expect(app.shows("side-chat-copy-btn")).toBe(false);
  expect(app.shows("side-chat-clear-btn")).toBe(false);
  expect(sideTexts.includes("Read-only · Cached") || sideTexts.includes("只读 · 复用缓存")).toBe(false);
  expect(sideTexts.includes("Read-only · Not saved") || sideTexts.includes("只读 · 不写入主对话")).toBe(false);
  expect(
    app.shows("id:right-pill-side-chat >> text:Side Chat") ||
      app.shows("id:right-pill-side-chat >> text:侧边对话"),
  ).toBe(true);
  expect(app.shows("btw-answer-card")).toBe(false);
  expect(btwRequests).toHaveLength(1);
  expect(normalMessages).toHaveLength(0);

  await app.type("side-chat-composer-input", "Does it validate relative redirect paths?");
  await app.press("side-chat-send-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("sanitizeReturnTo"));
  expect(app.texts().join(" ")).toContain("apps/server/src/routes/auth.ts");
  expect(app.shows("side-chat-mode-badge")).toBe(false);
  expect(app.shows("side-chat-copy-btn")).toBe(false);
  expect(app.shows("side-chat-clear-btn")).toBe(false);
  expect(btwRequests).toHaveLength(2);
  const secondPayload =
    typeof btwRequests[1] === "string"
      ? (JSON.parse(btwRequests[1]) as { stream?: boolean; history?: unknown[] })
      : (btwRequests[1] as { stream?: boolean; history?: unknown[] });
  expect(secondPayload.stream).toBe(true);
  expect(secondPayload.history).toEqual([
    {
      question: "Which file owns OAuth callback parsing?",
      answer: "The OAuth callback parser lives in `apps/server/src/routes/auth.ts` (read-only cache-safe check).",
    },
  ]);
  expect(normalMessages).toHaveLength(0);

  await new Promise((r) => setTimeout(r, 350));
  await maybeShoot(app, "after-side-chat-right-tab");
});

test("/btw inside TaskThreadTab opens RightPanel side-chat tab scoped to that task and never sends normal OAR input", async () => {
  const oarInputs: unknown[] = [];
  const btwCalls: unknown[] = [];
  const app = await start({
    "POST *api/oar/sessions/oar-sleep/input": (req) => {
      oarInputs.push(req.body);
      return { status: 200, body: {} };
    },
    "POST *api/oar/sessions/oar-sleep/btw": (req) => {
      btwCalls.push(req.body);
      const count = btwCalls.length;
      return {
        status: 200,
        body: {
          ok: true,
          question: count === 1 ? "Did login tests pass?" : "Which file has the regression test?",
          answer:
            count === 1
              ? "Yes — all regression tests in `auth.test.ts` passed before the worker went idle."
              : "The regression test is in `apps/server/src/routes/auth.test.ts`.",
          mode: "isolated_read_only",
          cacheSafe: true,
          toolsDisabled: true,
          persisted: false,
          runtime: "claude",
        },
      };
    },
  });

  await app.waitFor("started-task-t-sleep");
  await app.press("started-task-t-sleep");
  await app.waitFor("task-thread-tab-t-sleep");
  expect(app.shows("task-recap-banner-t-sleep")).toBe(false);

  await app.type("task-thread-composer-input", "/btw Did login tests pass?");
  await app.press("task-thread-send-btn");

  await app.waitFor("side-chat-tab");
  await app.waitFor("right-pill-side-chat");
  await app.waitUntil(() => app.texts().join(" ").includes("auth.test.ts"));
  const isolatedTexts = app.texts();
  expect(app.shows("side-chat-mode-badge")).toBe(false);
  expect(app.shows("side-chat-copy-btn")).toBe(false);
  expect(app.shows("side-chat-clear-btn")).toBe(false);
  expect(
    isolatedTexts.includes("Read-only · Isolated") || isolatedTexts.includes("只读 · 隔离"),
  ).toBe(false);
  expect(app.shows("btw-answer-card")).toBe(false);
  expect(btwCalls).toHaveLength(1);
  expect(oarInputs).toHaveLength(0);

  await app.type("side-chat-composer-input", "Which file has the regression test?");
  await app.press("side-chat-send-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("apps/server/src/routes/auth.test.ts"));
  expect(btwCalls).toHaveLength(2);
  expect(oarInputs).toHaveLength(0);

  await new Promise((r) => setTimeout(r, 350));
  await maybeShoot(app, "after-task-thread-side-chat-tab");
});

test("RightPanel + NewTabMenu exposes Side Chat tab and bare /side-chat opens it cleanly", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");

  await app.press("right-toggle-btn");
  await app.waitFor("right-newtab-btn");
  await app.press("right-newtab-btn");
  await app.waitFor("right-newtab-option-side-chat");
  await app.press("right-newtab-option-side-chat");

  await app.waitFor("side-chat-tab");
  await app.waitFor("side-chat-empty");
  await app.waitFor("side-chat-composer-bar");
  expect(app.shows("side-chat-mode-badge")).toBe(false);
  expect(app.shows("side-chat-copy-btn")).toBe(false);
  expect(app.shows("side-chat-clear-btn")).toBe(false);
  expect(app.shows("right-pill-side-chat")).toBe(true);

  await app.press("right-close-btn");
  await app.waitUntil(() => !app.shows("side-chat-tab"));

  await app.type("composer-input", "/side-chat");
  await app.press("composer-send-btn");
  await app.waitFor("side-chat-tab");
  await app.waitFor("side-chat-empty");
});


test("SideChat streams SSE responses and shows fallback truncation indicator when contextTruncated is true", async () => {
  const btwCalls: Array<{ question?: string; stream?: boolean; history?: unknown[] }> = [];
  const app = await start({
    "POST *api/teams/*/chief/threads/*/btw": (req) => {
      const body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as { question?: string; stream?: boolean; history?: unknown[] };
      btwCalls.push(body);
      const ssePayload = [
        `data: ${JSON.stringify({ type: "delta", delta: "Streamed answer " })}`,
        `data: ${JSON.stringify({ type: "delta", delta: "from 24-turn snapshot." })}`,
        `data: ${JSON.stringify({
          type: "done",
          result: {
            ok: true,
            question: body.question ?? "",
            answer: "Streamed answer from 24-turn snapshot.",
            mode: "isolated_read_only",
            cacheSafe: true,
            toolsDisabled: true,
            persisted: false,
            contextTruncated: true,
            contextWindow: { maxTurns: 24, maxChars: 24000, totalTurns: 36 },
          },
        })}`,
        "",
      ].join("\n\n");
      return {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        body: ssePayload,
      };
    },
  });

  await app.waitFor("composer-input");
  await app.type("composer-input", "/btw Summarize the long session");
  await app.press("composer-send-btn");

  await app.waitFor("side-chat-tab");
  await app.waitUntil(() => app.texts().join(" ").includes("Streamed answer from 24-turn snapshot."));
  await app.waitFor("side-chat-truncated-note");
  expect(btwCalls).toHaveLength(1);
  expect(btwCalls[0]?.stream).toBe(true);

  await new Promise((r) => setTimeout(r, 350));
  await maybeShoot(app, "after-side-chat-stream-and-truncated");
});
