import { expect, test } from "nsh/test";
import type { CairnMessage } from "./src/api/types";
import { closingWords, placeThreadReports, threadReportOf } from "./src/lib/thread-reports";
import { groupTitle, reportsTitle, stepTime, stepTitle } from "./src/lib/trace-text";
import { checkoutBranch, groupOarRecords, type WorkStep } from "./src/lib/work-trace";
import { placeCoordinatorWork } from "./src/lib/coordinator-work";
import { open } from "./test/open-app";

const step = (title: string, over: Partial<WorkStep> = {}): WorkStep => ({ key: `${title}-${over.command ?? ""}`, kind: "tool", title, detail: "", status: "done", icon: "plug", ...over });
const at = (globalSeq: number, kind: string, payload: Record<string, unknown>, ms = globalSeq * 1000) =>
  ({ sessionId: "s", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: ms, kind, payload }) as never;
const say = (id: string, role: string, content: unknown, createdAt: number) => ({ id, role, content, createdAt }) as CairnMessage;
const report = (id: string, todoId: string, createdAt: number, over: Record<string, unknown> = {}) =>
  say(id, "system", JSON.stringify({ kind: "thread-report", todoId, phase: "done", seqNum: 1, title: `任务 ${todoId}`, ...over }), createdAt);

test("a stretch of mixed steps reads as a sentence, never as a list of tool names with a count", () => {
  const reads = [step("Read", { command: "docs/AGENTS.md" }), step("Read", { command: "README.md" })];
  const zh = (steps: WorkStep[], active = false) => groupTitle(steps, active, "zh");
  expect(zh([...reads, step("memory_search"), step("list_tasks")])).toBe("读取 2 个文件、搜索记忆和查看任务列表");
  expect(zh([reads[0]!, step("Search"), step("Find Files")])).toBe("读取 AGENTS.md 和搜索文件");
  expect(zh([reads[0]!, step("Edit", { command: "a.ts" }), step("Write", { command: "a.ts" }), step("Search"), step("Run Command")])).toBe("读取 AGENTS.md、修改 a.ts 等 5 步");
  expect(zh([step("Run Command", { command: "a" }), step("Run Command", { command: "b", status: "failed" })])).toBe("运行了 2 次命令（1 步失败）");
  expect(zh([step("Run Command"), step("connector_github__search_issues")])).toBe("运行了 1 次命令和使用 Search Issues");
  expect(groupTitle([...reads, step("memory_search"), step("list_tasks")], false, "en")).toBe("Read 2 files and used Search Memory and List tasks");
});

test("Find Tools stays observable inside WorkTrace, coalescing consecutive calls with debug details while preserving failures and non-adjacent calls", () => {
  const manual = groupOarRecords([
    at(1, "tool", { tool: "read_file", callId: "a", stage: "started", input: "{}" }),
    at(2, "tool", { callId: "a", stage: "input", input: { AbsolutePath: "/home/me/.gemini/antigravity-cli/mcp/cairn/memory_search.json" } }),
    at(3, "tool", { callId: "a", stage: "ended", result: "ok" }),
    at(4, "tool", { tool: "memory_search", callId: "b", stage: "ended", result: "ok", input: { query: "发布" } }),
  ])[0]?.steps ?? [];
  expect(manual.map((s) => stepTitle(s, "zh"))).toEqual(["查找工具", "搜索记忆"]);

  const doubaoRun = groupOarRecords([
    at(1, "tool", { tool: "查找合适的工具", callId: "d1", stage: "started", input: { query: "" } }, 1000),
    at(2, "tool", { callId: "d1", stage: "ended", result: "ok", output: "schema-1" }, 1060),
    at(3, "tool", { tool: "查找合适的工具", callId: "d2", stage: "started", input: { query: "" } }, 1100),
    at(4, "tool", { callId: "d2", stage: "ended", result: "ok", output: "schema-2" }, 1150),
    at(5, "tool", { tool: "查找合适的工具", callId: "d3", stage: "started", input: { query: "" } }, 1200),
    at(6, "tool", { callId: "d3", stage: "ended", result: "ok", output: "schema-3" }, 1270),
  ])[0]?.steps ?? [];
  expect(doubaoRun.length).toBe(1);
  expect(stepTitle(doubaoRun[0]!, "zh")).toBe("查找了 3 次工具");
  expect(stepTitle(doubaoRun[0]!, "en")).toBe("Searched tools 3 times");
  expect(doubaoRun[0]!.detail).toContain("schema-1");
  expect(doubaoRun[0]!.detail).toContain("schema-2");
  expect(doubaoRun[0]!.detail).toContain("schema-3");

  const dedupQueries = groupOarRecords([
    at(1, "tool", { tool: "ToolSearch", callId: "q1", stage: "ended", result: "ok", input: { query: "list_tasks" }, output: "ok-1" }),
    at(2, "tool", { tool: "mcp_search_tools", callId: "q2", stage: "ended", result: "ok", input: { query: "ask_user" }, output: "ok-2" }),
    at(3, "tool", { tool: "ToolSearch", callId: "q3", stage: "ended", result: "ok", input: { query: "list_tasks" }, output: "ok-3" }),
  ])[0]?.steps ?? [];
  expect(dedupQueries.length).toBe(1);
  expect(stepTitle(dedupQueries[0]!, "zh")).toBe("查找了 3 次工具");
  expect(stepTitle(dedupQueries[0]!, "en")).toBe("Searched tools 3 times");
  expect(dedupQueries[0]!.input).toContain("list_tasks");
  expect(dedupQueries[0]!.input).toContain("ask_user");

  const separated = groupOarRecords([
    at(1, "tool", { tool: "ToolSearch", callId: "s1", stage: "ended", result: "ok", input: { query: "list_tasks" } }),
    at(2, "tool", { tool: "list_tasks", callId: "t1", stage: "ended", result: "ok" }),
    at(3, "tool", { tool: "ToolSearch", callId: "s2", stage: "ended", result: "ok", input: { query: "memory_search" } }),
  ])[0]?.steps ?? [];
  expect(separated.map((s) => stepTitle(s, "zh"))).toEqual(["查找工具", "查看任务列表", "查找工具"]);

  const failed = groupOarRecords([
    at(1, "tool", { tool: "ToolSearch", callId: "f1", stage: "ended", result: "ok", input: { query: "list_tasks" } }),
    at(2, "tool", { tool: "ToolSearch", callId: "f2", stage: "ended", result: "failed", input: { query: "ask_user" } }),
  ])[0]?.steps ?? [];
  expect(failed.length).toBe(1);
  expect(failed[0]!.status).toBe("failed");
  expect(stepTitle(failed[0]!, "zh")).toBe("查找了 2 次工具");

  const withQuestion = groupOarRecords([
    at(1, "tool", { tool: "ToolSearch", callId: "a", stage: "ended", result: "ok", input: { query: "ask_user" } }),
    at(2, "tool", { tool: "AskUserQuestion", callId: "q", stage: "ended", result: "ok", input: {} }),
    at(3, "question", { text: "发布走哪个渠道？" }),
  ]);
  expect(withQuestion.map((item) => item.kind)).toEqual(["work", "question"]);
});

test("while it works, the title is the step it is on, and between steps it is thinking", () => {
  const running = step("Run Command", { command: "pnpm test", status: "running" });
  expect(groupTitle([step("Read", { command: "a.ts" }), running], true, "zh")).toBe("正在运行命令 pnpm test");
  expect(groupTitle([step("Read", { command: "a.ts" }), { ...running, description: "跑一遍测试" }], true, "zh")).toBe("跑一遍测试");
  expect(groupTitle([step("Read", { command: "a.ts" }), step("Search")], true, "zh")).toBe("思考中");
});

test("a step is titled by what the model said it was for, whichever field its runtime puts that in, with the time it took", () => {
  const steps = groupOarRecords([
    at(1, "tool", { tool: "run_command", callId: "a", stage: "started", input: { CommandLine: "git status", toolSummary: "看看有没有没提交的改动" } }),
    at(2, "tool", { callId: "a", stage: "ended", result: "ok" }, 13_400),
    at(3, "tool", { tool: "bash", callId: "b", stage: "started", input: { command: "ls", description: "列出文件" } }, 14_000),
    at(4, "tool", { callId: "b", stage: "ended", result: "ok" }, 14_200),
  ])[0]?.steps ?? [];
  expect(steps.map((s) => [stepTitle(s, "zh"), stepTime(s, "zh")])).toEqual([["看看有没有没提交的改动", "12 秒"], ["列出文件", ""]]);
});

test("reports that arrive together stand together, the latest word of each task once, and work between them parts them", () => {
  const rows = [say("a", "assistant", "派出去了", 1), report("r1", "t1", 2, { phase: "needs-you" }), report("r2", "t2", 3), report("r3", "t1", 4), say("b", "assistant", "都好了", 5), report("r4", "t2", 6)];
  const shape = (from: (id: string) => boolean) => {
    const placed = placeThreadReports(rows, from);
    return [[...placed.at].map(([id, list]) => [id, list.map((r) => `${r.todoId} ${r.phase}`)]), [...placed.joined]];
  };
  expect(shape(() => false)).toEqual([[["r1", ["t2 done", "t1 done"]], ["r4", ["t2 done"]]], ["r2", "r3"]]);
  expect(shape((id) => id === "r3")).toEqual([[["r1", ["t1 needs-you", "t2 done"]], ["r3", ["t1 done"]], ["r4", ["t2 done"]]], ["r2"]]);
  expect(threadReportOf(say("x", "system", JSON.stringify({ kind: "thread-report", todoId: "t", title: "没有阶段" }), 1))).toBe(null);
  expect(reportsTitle({ all: 3, failed: 1, waiting: 1 }, "zh")).toBe("2 个任务已回报，1 个失败，1 个任务在等你");
  expect(reportsTitle({ all: 1, failed: 0, waiting: 0 }, "en")).toBe("1 task reported back");
});

test("a report's closing words are plain text, even when a picture was cut off in the middle", () => {
  const words = (line: string) => closingWords({ todoId: "t", phase: "done", seqNum: 1, title: "t", line });
  expect(words("![改前](attachment:a/b.png) **修好了**，见 [PR 12](https://example.com/12) ![改后 · 浅色主…")).toBe("修好了，见 PR 12");
  expect(words("![改前](attachment:a/b.png)")).toBe("");
});

test("the thinking after a report is kept, though the report is the last row of its turn", () => {
  const records = [at(1, "user", { text: "[wake]" }), at(2, "thinking", { text: "两个都回来了" }), at(4, "tool", { tool: "bash", callId: "c", stage: "started", input: { command: "ls" } })];
  const placed = placeCoordinatorWork([say("u", "user", "做两件事", 100), report("r", "t1", 1500)], records, true);
  expect(placed.trailing?.steps.map((s) => s.kind)).toEqual(["thinking", "tool"]);
});

test("the branch comes from the task's first receipt, and only once its beginning is loaded", () => {
  const receipt = { type: "git_receipt", output: { branch: "cairn/task-t1" } };
  expect(checkoutBranch([at(1, "user", { text: "做" }), at(2, "tool", receipt)])).toBe("cairn/task-t1");
  expect(checkoutBranch([at(41, "user", { text: "做" }), at(42, "tool", receipt)])).toBe("");
});

const TODOS = [
  { id: "t1", title: "修复登录跳转", projectId: "p1", section: "done", phase: "done", seqNum: 1, oarSessionId: "oar-t1", sourceKind: "orchestration", sourceRef: "chief:1", execution: { runtime: "claude" } },
  { id: "t2", title: "整理发布说明", projectId: "p1", section: "needs_input", phase: "building", seqNum: 2, oarSessionId: "oar-t2", sourceKind: "orchestration", sourceRef: "chief:1", execution: { runtime: "codex" } },
];
const page = (...records: unknown[]) => ({ status: 200, body: { records, summary: {}, latestGlobalSeq: records.length } });

const start = () =>
  open("./App.tsx", {
    platform: "macos", width: 1280, height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: TODOS, machines: [],
          chiefThreads: [{ id: "chief-1", title: "Coordinator" }, { id: "chief-2", title: "cairn", projectId: "p1" }],
          coordinatorChief: { threadId: "chief-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            say("u", "user", "登录和发布说明一起做", 1000),
            say("a", "assistant", "两个任务都派出去了。", 2000),
            report("r1", "t1", 3000, { title: "修复登录跳转", line: "登录后回到原来的页面" }),
            report("r2", "t2", 4000, { title: "整理发布说明", phase: "needs-you", line: "要不要写内部改动？" }),
            say("b", "assistant", "登录修好了，发布说明在等你。", 5000),
          ],
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": page(at(1, "user", { text: "修复登录完成后没有跳回原页面。" }), at(2, "assistant", { text: "修好了。" }), at(3, "tool", { type: "git_receipt", output: { branch: "cairn/task-t1" } })),
      "GET *api/oar/sessions/*/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
    },
  });

test("tasks that report back show in the conversation that started them, and open from there", async () => {
  const app = await start();
  await app.waitFor("task-report-t2");
  expect(app.count("thread-reports")).toBe(1);
  expect(app.texts()).toContain("1 个任务已回报，1 个任务在等你");
  expect(app.texts()).toContain("登录后回到原来的页面");
  expect(app.shows("task-check-circle") && app.shows("task-help")).toBe(true);
  const y = app.layout("thread-reports")!.y;
  expect(app.layout("text:两个任务都派出去了。")!.y < y && y < app.layout("text:登录修好了，发布说明在等你。")!.y).toBe(true);
  await app.press("task-report-t1");
  await app.waitFor("task-thread-tab-t1");
});

test("a task says which conversation it came from and on which branch it works, and leads back there", async () => {
  const app = await start();
  await app.waitFor("task-report-t1");
  await app.press("task-report-t1");
  await app.waitFor("task-origin");
  expect(app.texts()).toContain("来自 Coordinator");
  expect(app.texts()).toContain("cairn/task-t1");
  expect(app.shows("panel-breadcrumb")).toBe(false);
  await app.press("right-expand-btn");
  await app.waitFor("panel-breadcrumb");
  expect(app.shows("conversation-pane")).toBe(false);
  const crumb = app.layout("breadcrumb-here")!;
  expect(crumb.x + crumb.width <= app.layout("right-tab-track")!.x).toBe(true);
  await app.press("breadcrumb-parent");
  await app.waitFor("conversation-pane");
  expect(app.shows("panel-breadcrumb")).toBe(false);
  expect(app.shows("task-thread-tab-t1")).toBe(true);
});
