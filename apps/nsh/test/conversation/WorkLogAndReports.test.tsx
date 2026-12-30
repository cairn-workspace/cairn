import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { expect, test } from "nsh/test";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../../packages/shared/src/protocol/stream";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";
import { isPureSystemNoise } from "../../src/lib/format";
import { placeReportedTasks } from "../../src/lib/reported-tasks";
import { taskOriginConversation } from "../../src/lib/task-origin";
import { groupTitle, longStepDuration, reportedBackHeading, stepDuration } from "../../src/lib/trace-text";
import { describeTool, groupOarRecords, stepMark, taskCheckoutBranch, type WorkStep } from "../../src/lib/work-trace";
import { open } from "../open-app";

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/work-log-${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

const toolStep = (name: string, key: string): WorkStep => ({ key, kind: "tool", detail: "", status: "done", ...describeTool(name) });

test("mixed steps read as a sentence, toolSummary carries description + duration, and git receipt exposes checkout branch", () => {
  const mixed = [
    toolStep("Read", "r1"),
    toolStep("Read", "r2"),
    toolStep("Read", "r3"),
    toolStep("memory_search", "m1"),
    toolStep("list_tasks", "l1"),
  ];
  expect(groupTitle(mixed, false, "en")).toBe("Read 3 files, search memory and list tasks");
  expect(groupTitle(mixed, false, "zh")).toBe("读取 3 个文件、搜索记忆和列出任务");

  const records: OarStreamRecord[] = [
    { sessionId: "s1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000, kind: "user", payload: { text: "Check logs" } },
    { sessionId: "s1", runEpoch: 1, oarSeq: 2, globalSeq: 2, at: 1500, kind: "thinking", payload: { text: "Inspecting workspace" } },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 3,
      globalSeq: 3,
      at: 3000,
      kind: "tool",
      payload: { callId: "c1", tool: "bash", stage: "started", input: { command: "git status", toolSummary: "Check repository status" } },
    },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 4,
      globalSeq: 4,
      at: 5200,
      kind: "tool",
      payload: { callId: "c1", tool: "bash", stage: "ended", result: "ok", output: "clean" },
    },
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 5,
      globalSeq: 5,
      at: 6000,
      kind: "tool",
      payload: {
        type: GIT_RECEIPT_STREAM_TYPE,
        name: "git_receipt",
        stage: "ended",
        result: "ok",
        output: { branch: "feat/readable-work-log", headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ahead: 1, files: ["apps/nsh/src/lib/trace-text.ts"], pushed: true, reason: null },
      },
    },
  ];

  const grouped = groupOarRecords(records, false);
  const work = grouped.find((item) => item.kind === "work");
  const thought = work?.steps?.find((step) => step.kind === "thinking");
  const tool = work?.steps?.find((step) => step.kind === "tool");
  expect(thought?.icon).toBe("sparkles");
  expect(tool?.description).toBe("Check repository status");
  expect(tool?.durationMs).toBe(2200);
  expect(stepDuration(tool?.durationMs, "en")).toBe("2s");
  expect(taskCheckoutBranch(records)).toBe("feat/readable-work-log");

  const reportMessages: CairnMessage[] = [
    { id: "m1", role: "user", content: "Start both tasks", createdAt: 1 },
    { id: "r1", role: "system", content: { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "Fix parser", line: "All parser tests pass." }, createdAt: 2 },
    { id: "r2", role: "system", content: { kind: "thread-report", todoId: "t2", phase: "review", seqNum: 2, title: "Update docs", line: "Draft ready for review." }, createdAt: 3 },
    { id: "m2", role: "assistant", content: "Both tasks are back.", createdAt: 4 },
  ];
  expect(isPureSystemNoise(reportMessages[1])).toBe(false);
  const placed = placeReportedTasks(reportMessages, new Set());
  expect(placed.forReply.get("m2")?.length).toBe(2);
  expect(placed.standaloneBefore.size).toBe(0);
  expect(reportedBackHeading(2, "en")).toBe("2 tasks reported back");

  const origin = taskOriginConversation(
    { id: "t1", title: "Fix parser", sourceRef: "chief:release-prep" },
    {
      teamId: "team-demo",
      user: { id: "u1", name: "Alex", locale: "en" },
      projects: [],
      todos: [],
      machines: [],
      chiefThreads: [{ id: "chief-release-prep", projectId: null, title: "Release Prep" }],
      coordinatorChief: { threadId: "chief-release-prep" },
    },
    "en",
  );
  expect(origin?.title).toBe("Release Prep");
  expect(origin?.view).toEqual({ kind: "coordinator" });
});

test("conversation renders reported-back task cards and pressing opens the task with origin link, breadcrumb, checkout branch, and readable work log", async () => {
  const oarRecords: OarStreamRecord[] = [
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000, kind: "user", payload: { text: "Fix the parser edge cases" } },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 2, globalSeq: 2, at: 1200, kind: "thinking", payload: { text: "Checking parser rules" } },
    {
      sessionId: "oar-t1",
      runEpoch: 1,
      oarSeq: 3,
      globalSeq: 3,
      at: 2600,
      kind: "tool",
      payload: { callId: "c-read-1", tool: "read_file", stage: "started", input: { path: "src/a.ts", toolSummary: "Inspect parser grammar" } },
    },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: 4900, kind: "tool", payload: { callId: "c-read-1", tool: "read_file", stage: "ended", result: "ok", output: "ok" } },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 5, globalSeq: 5, at: 5000, kind: "tool", payload: { callId: "c-read-2", tool: "read_file", stage: "ended", result: "ok", input: { path: "src/b.ts" }, output: "ok" } },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 6, globalSeq: 6, at: 5100, kind: "tool", payload: { callId: "c-read-3", tool: "read_file", stage: "ended", result: "ok", input: { path: "src/c.ts" }, output: "ok" } },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 7, globalSeq: 7, at: 5200, kind: "tool", payload: { callId: "c-mem", tool: "memory_search", stage: "ended", result: "ok", input: { query: "parser" }, output: "found" } },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 8, globalSeq: 8, at: 5300, kind: "tool", payload: { callId: "c-list", tool: "list_tasks", stage: "ended", result: "ok", input: {}, output: "[]" } },
    {
      sessionId: "oar-t1",
      runEpoch: 1,
      oarSeq: 9,
      globalSeq: 9,
      at: 5400,
      kind: "tool",
      payload: {
        type: GIT_RECEIPT_STREAM_TYPE,
        name: "git_receipt",
        stage: "ended",
        result: "ok",
        output: { branch: "feat/parser-edge-cases", headSha: "1111111111111111111111111111111111111111", ahead: 1, files: ["src/a.ts"], pushed: true, reason: null },
      },
    },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 10, globalSeq: 10, at: 6000, kind: "assistant", payload: { text: "All parser tests pass." } },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    localeSettings: { languages: ["en"] },
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [
            { id: "t1", title: "Fix parser", projectId: "p1", phase: "done", oarSessionId: "oar-t1", sourceRef: "chief:release-prep" },
            { id: "t2", title: "Update docs", projectId: "p1", phase: "review", oarSessionId: "oar-t2", sourceRef: "chief:release-prep" },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-release-prep", projectId: null, title: "Release Prep" }],
          coordinatorChief: { threadId: "chief-release-prep" },
        },
      },
      "GET *conversations/chief-release-prep/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m-user", role: "user", content: "Run both tasks", createdAt: 1 },
            { id: "rep-1", role: "system", content: { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "Fix parser", line: "All parser tests pass." }, createdAt: 2 },
            { id: "rep-2", role: "system", content: { kind: "thread-report", todoId: "t2", phase: "review", seqNum: 2, title: "Update docs", line: "Draft ready for review." }, createdAt: 3 },
            { id: "m-reply", role: "assistant", content: "[Fix parser](todo:t1) and [Update docs](todo:t2) reported back.", createdAt: 4 },
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: oarRecords, summary: {}, latestGlobalSeq: oarRecords.length } },
      "GET *api/oar/sessions/oar-t1/stream*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
      "GET *api/oar/sessions/oar-t1": { status: 200, body: { id: "oar-t1", status: "completed" } },
    },
  });

  await app.waitFor("open-mention-t1");
  expect(app.shows("reported-task-group")).toBe(false);
  expect(app.shows("open-mention-t2")).toBe(true);
  await maybeShoot(app, "01-reported-inline-chips");

  await app.press("open-mention-t1");
  await app.waitFor("task-checkout-branch");
  await app.waitFor("task-origin-link");
  const taskTexts = app.texts().join(" ");
  expect(taskTexts).toContain("From Release Prep");
  expect(taskTexts).toContain("Working directory created");
  expect(taskTexts).toContain("feat/parser-edge-cases");
  expect(taskTexts).toContain("Worked for 5s");
  await maybeShoot(app, "02-task-origin-checkout-and-sentence");

  await app.press("trace-turn");
  await app.waitFor("work-thought-row");
  expect(app.shows("work-thought-icon")).toBe(false);
  await app.waitFor("trace-group");
  expect(app.texts().join(" ")).toContain("Read 3 files, search memory and list tasks");
  await app.press("trace-group");
  await app.waitFor("work-tool-description");
  expect(app.shows("work-tool-duration")).toBe(false);
  expect(app.shows("work-tool-mark")).toBe(false);
  await app.press("work-tool-row >> nth=0");
  await app.waitFor("work-tool-exact-duration");
  const expandedTexts = app.texts().join(" ");
  expect(expandedTexts).toContain("Inspect parser grammar");
  expect(expandedTexts).toContain("2s");
  await maybeShoot(app, "03-expanded-thinking-icon-and-summary-duration");

  await app.press("task-origin-link");
  await app.waitFor("open-mention-t1");
});

test("standalone task view shows top-bar origin breadcrumb that navigates back to parent conversation", async () => {
  const oarRecords: OarStreamRecord[] = [
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000, kind: "user", payload: { text: "Fix the parser edge cases" } },
    {
      sessionId: "oar-t1",
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: 2000,
      kind: "tool",
      payload: {
        type: GIT_RECEIPT_STREAM_TYPE,
        name: "git_receipt",
        stage: "ended",
        result: "ok",
        output: {
          branch: "feat/parser-edge-cases",
          headSha: "1111111111111111111111111111111111111111",
          ahead: 1,
          files: ["src/a.ts"],
          pushed: true,
          reason: null,
        },
      },
    },
    { sessionId: "oar-t1", runEpoch: 1, oarSeq: 3, globalSeq: 3, at: 3000, kind: "assistant", payload: { text: "All parser tests pass." } },
  ];

  const standaloneBootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "en" },
    projects: [{ id: "p1", name: "cairn" }],
    todos: [
      { id: "t1", title: "Fix parser", projectId: "p1", phase: "done", oarSessionId: "oar-t1", sourceRef: "chief:release-prep" },
    ],
    machines: [],
    chiefThreads: [{ id: "chief-release-prep", projectId: null, title: "Release Prep" }],
    coordinatorChief: { threadId: "chief-release-prep" },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    localeSettings: { languages: ["en"] },
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: standaloneBootstrap }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t1", projectId: "p1" } }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: standaloneBootstrap,
      },
      "GET *conversations/chief-release-prep/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m-user", role: "user", content: "Run parser task", createdAt: 1 },
            { id: "rep-1", role: "system", content: { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "Fix parser", line: "All parser tests pass." }, createdAt: 2 },
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: oarRecords, summary: {}, latestGlobalSeq: oarRecords.length } },
      "GET *api/oar/sessions/oar-t1/stream*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
      "GET *api/oar/sessions/oar-t1": { status: 200, body: { id: "oar-t1", status: "completed" } },
    },
  });

  await app.waitFor("task-origin-breadcrumb");
  await app.waitFor("task-origin-link");
  await app.waitFor("task-checkout-branch");
  const texts = app.texts().join(" ");
  expect(texts).toContain("Release Prep");
  expect(texts).toContain("From Release Prep");
  expect(texts).toContain("Working directory created");
  expect(texts).toContain("feat/parser-edge-cases");
  await maybeShoot(app, "04-standalone-task-origin-breadcrumb");

  await app.press("task-origin-breadcrumb");
  await app.waitFor("reported-tasks-heading");
});

test("only a step that changed something or used another app has an icon, only a long one its time", () => {
  const marked = (name: string) => stepMark(describeTool(name));
  for (const name of ["read_file", "run_command", "search_web", "list_tasks", "inspect_task", "memory_search"]) expect(marked(name)).toBe(null);
  expect(marked("edit_file")).toBe("file");
  expect(marked("dispatch_task")).toBe("git-branch");
  expect(marked("mcp__github__create_issue")).toBe("plug");
  const step = { key: "a", kind: "tool", title: "Read", detail: "", icon: "file" } as const;
  expect(longStepDuration({ ...step, durationMs: 2999 }, "zh")).toBe("");
  expect(longStepDuration({ ...step, durationMs: 5000 }, "en")).toBe("5s");
});
