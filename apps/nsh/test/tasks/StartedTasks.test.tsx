import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { OAR_MANAGED_HARNESSES } from "../../../../packages/shared/src/contracts/oar-harnesses";
import { PHASE_VALUES } from "../../../../packages/shared/src/protocol/phase";
import type { CairnMessage, CairnTodo } from "../../src/api/types";
import { phaseLabel } from "../../src/lib/format";
import { placeStartedTasks } from "../../src/lib/started-tasks";
import { taskStanding, taskTone, withLatinSpaces } from "../../src/lib/task-standing";
import { settling } from "../../src/ui/state-sign";
import { hasEngineMark } from "../../src/ui/icons";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, title, projectId: "p1", section: "working", phase: "building", seqNum: 1, oarSessionId: `oar-${id}`, execution: { runtime: "claude" }, ...over,
});
const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number, over: Record<string, unknown> = {}) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at, ...over } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1000 * globalSeq, kind, payload,
});
const bash = (sessionId: string, seq: number, command: string) =>
  rec(sessionId, seq, "tool", { tool: "bash", callId: `c${seq}`, stage: "started", input: { command } });
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200, body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse = (parts: { body: string; delay?: number }[]): StubResponse => ({
  status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts, open: true,
});
const frame = (record: ReturnType<typeof rec>) =>
  `data: ${JSON.stringify({ type: "records", sessionId: record.sessionId, records: [record] })}\nid: ${record.globalSeq}\n\n`;
const ASK = say("u", "user", "登录和更新日志一起做", 1000);
const PLAN = say("a", "assistant", "分成两个任务做。", 2000);
const TWO = [ASK, PLAN, made("d1", { id: "t1" }, 3000), made("d2", { id: "t2" }, 4000)];

type Route = StubResponse | ((req: StubRequest) => StubResponse);
const start = (messages: unknown[], todos: unknown[], network: Record<string, Route> = {}) => {
  const ws = createFakeTeamWs(network);
  return open("../../App.tsx", {
    platform: "macos", width: 1280, height: 820,
    network: {
      ...ws.network,
      ...network,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos, machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": page(),
      "GET *api/oar/sessions/*/events*": sse([]),
      ...network,
    },
  });
};

test("tasks started in one step form one group where they were started, before the next reply", async () => {
  const app = await start([...TWO, say("b", "assistant", "都派出去了。", 5000)], [todo("t1", "修复登录"), todo("t2", "写更新日志", { execution: { runtime: "codex" } })]);
  await app.waitFor("started-task-t2");
  expect(app.count("task-group")).toBe(1);
  expect(app.shows("chief-work-group")).toBe(false);
  const y = app.layout("task-group")!.y;
  const plan = app.layout("text:分成两个任务做。")!;
  expect(y - plan.y - plan.height).toBeLessThan(24);
  expect(y < app.layout("text:都派出去了。")!.y).toBe(true);
});

test("a running task shows the step it is on and follows it live", async () => {
  const app = await start(TWO, [todo("t1", "修复登录"), todo("t2", "写更新日志", { phase: "queued", section: "up_next" })], {
    "GET *api/oar/sessions/oar-t1/records*": page(bash("oar-t1", 1, "pnpm test auth")),
    "GET *api/oar/sessions/oar-t1/events*": sse([{ body: frame(bash("oar-t1", 2, "git diff --stat")), delay: 300 }]),
  });
  await app.waitFor("text:\u200e运行命令 pnpm test auth");
  await app.waitFor("text:\u200e运行命令 git diff --stat");
  expect(app.texts()).toContain("等前置任务完成");
  expect(app.shows("task-ring-turning") && app.shows("task-ring-still")).toBe(true);
});

test("each task is a row of its own with the same shape in every state", async () => {
  const phases = ["building", "queued", "waiting_merge", "failed", "done", "stopped"];
  const ids = phases.map((_, i) => `t${i}`);
  const app = await start(
    [ASK, PLAN, ...ids.map((id, i) => made(`d${i}`, { id }, 3000 + i))],
    phases.map((phase, i) => todo(`t${i}`, `任务 ${phase}`, { phase, seqNum: i + 1, ...({ queued: { section: "up_next" }, done: { section: "resolved" }, stopped: { section: "stopped" } } as Record<string, object>)[phase] })),
  );
  await app.waitFor("started-task-t5");
  const rows = ids.map((id) => app.layout(`started-task-${id}`)!);
  for (const [i, row] of rows.entries()) {
    expect([row.width, row.height]).toEqual([361, 55]);
    if (i > 0) expect(row.y - rows[i - 1]!.y).toBe(61);
    const sign = app.layout(`task-state-${ids[i]}`)!;
    const rightInset = row.x + row.width - sign.x - sign.width;
    expect(rightInset).toBeGreaterThanOrEqual(12);
    expect(rightInset).toBeLessThanOrEqual(13);
    expect(sign.y - row.y).toBe(9);
  }
  expect(app.count("task-ring-turning")).toBe(2);
  expect(app.count("task-check-circle")).toBe(2);
  expect(app.texts()).not.toContain("已停止");
  for (const sign of ["task-ring-still", "task-git-merge", "task-x-circle", "task-check-circle"]) expect([sign, app.shows(sign)]).toEqual([sign, true]);
});

test("a finished ring closes into its circle quickly, slowing at the end", () => {
  expect([settling(-5), settling(0), settling(200), settling(900)]).toEqual([0, 0, 1, 1]);
  expect(settling(33) > 0.35 && settling(100) > 0.85 && settling(100) < 1).toBe(true);
});

test("a task about to start already turns, one behind another task stays still", async () => {
  const app = await start(TWO, [todo("t1", "修复登录", { phase: "queued" }), todo("t2", "写更新日志", { phase: "queued", section: "up_next" })]);
  await app.waitFor("text:准备开工");
  expect(app.texts()).toContain("等前置任务完成");
  expect([app.count("task-ring-turning"), app.count("task-ring-still")]).toEqual([2, 2]);
});

test("each row says what the task needs from the owner, and opens the task", async () => {
  const app = await start(TWO, [
    todo("t1", "修复登录", { phase: "waiting_merge", hasChanges: true, seqNum: 12 }),
    todo("t2", "写更新日志", { phase: "done", section: "resolved" }),
  ]);
  await app.waitFor("text:待合并");
  expect(app.texts()).toContain("已完成");
  expect(app.shows("task-git-merge") && app.shows("task-check-circle")).toBe(true);
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  expect(app.shows("right-pill-task-thread")).toBe(true);
  expect(app.shows("task-group")).toBe(true);
  expect(app.texts()).toContain("修复登录");
});

test("each row carries the logo of the agent doing it", async () => {
  const three = [ASK, PLAN, made("d1", { id: "t1" }, 3000), made("d2", { id: "t2" }, 4000), made("d3", { id: "t3" }, 4500)];
  const app = await start(three, [
    todo("t1", "修复登录"),
    todo("t2", "写更新日志", { execution: { runtime: "codex" } }),
    todo("t3", "豆包任务", { execution: { runtime: "acp", provider: "acp:doubao", modelId: "doubao-seed-code" } }),
  ]);
  await app.waitFor("started-task-t3");
  expect(app.shows("task-agent-claude") && app.shows("task-agent-codex") && app.shows("task-agent-acp-doubao")).toBe(true);
  await app.press("started-task-t3");
  await app.waitFor("task-thread-tab-t3");
  expect(app.shows("right-pill-task-thread")).toBe(true);
});

test("text that starts in Chinese keeps the Latin font's narrow space", () => {
  expect(withLatinSpaces("升级 Node 24")).toBe("\u200e升级 Node 24");
  expect(withLatinSpaces("等你确认 · 有改动")).toBe("等你确认 · 有改动");
  expect(withLatinSpaces("Safari 登录")).toBe("Safari 登录");
});

test("a task being merged no longer asks for the owner", () => {
  const merge = (state?: string) => taskTone({ id: "t", title: "t", phase: "waiting_merge", ...(state ? { ship: { state, target: "main" } } : {}) } as never);
  expect(merge()).toBe("waiting");
  expect(merge("shipping")).toBe("running");
  expect(merge("queued")).toBe("waiting");
  expect(merge("failed")).toBe("waiting");
  expect(taskTone(todo("t", "任务", { waitingOn: { on: "machine" } }) as CairnTodo)).toBe("done");
  expect(taskTone(todo("t", "任务", { quotaWait: { kind: "quota" } }) as CairnTodo)).toBe("done");
});

test("a task that is held up says by what, and never shows a bare queue or number", () => {
  const says = (over: Record<string, unknown>) => taskStanding(todo("t", "任务", over) as CairnTodo);
  const merging = (ship: Record<string, unknown>) => says({ phase: "waiting_merge", hasChanges: true, ship: { at: 1, ...ship } });
  expect(says({ phase: "queued" })).toBe("准备开工");
  expect(says({ phase: "queued", section: "up_next" })).toBe("等前置任务完成");
  expect(says({ waitingOn: { on: "machine" } })).toBe("等待执行机上线");
  expect(says({ quotaWait: { kind: "quota" } })).toBe("额度用完，等待恢复");
  expect(merging({ state: "queued", ahead: 2 })).toBe("待合并");
  expect(merging({ state: "queued", ahead: 0 })).toBe("待合并");
  expect(merging({ state: "shipping" })).toBe("正在合并");
  expect(merging({ state: "failed" })).toBe("合并没成功");
  for (const phase of PHASE_VALUES) expect([phase, /#|排队中/.test(says({ phase, seqNum: 14 }))]).toEqual([phase, false]);
});

test("the task panel and the open task say the same as the row in the conversation", async () => {
  const app = await start(TWO, [
    todo("t1", "修复登录", { phase: "queued", section: "up_next", seqNum: 14 }),
    todo("t2", "写更新日志", { phase: "waiting_merge", hasChanges: true, ship: { state: "failed", at: 1 } }),
  ]);
  await app.waitFor("started-task-t2");
  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t2");
  const times = (text: string) => app.texts().filter((shown) => shown.replace("\u200e", "").split(" · ").at(-1) === text).length;
  expect(times("等前置任务完成")).toBe(2);
  expect(times("合并没成功")).toBe(2);
  expect(app.texts().some((shown) => shown.includes("#14"))).toBe(false);
  await app.press("task-row-t2");
  await app.waitFor("task-thread-tab-t2");
  expect(app.shows("started-task-t2")).toBe(true);
  expect(times("合并没成功")).toBe(1);
  expect(app.shows("合并没成功")).toBe(true);
  expect(app.shows("task-state")).toBe(false);
});

test("only tasks that were really created and still exist are listed, each once", () => {
  const todos = [todo("t1", "甲"), todo("t2", "乙", { archivedAt: 9 }), todo("t3", "丙")] as CairnTodo[];
  const placed = placeStartedTasks(
    [
      made("d1", { content: [{ type: "text", text: '{"id":"t1"}' }] }, 1),
      made("d1-again", { id: "t1" }, 2),
      made("d2", { id: "t2" }, 3),
      made("gone", { id: "t9" }, 4),
      made("failed", { id: "t3" }, 5, { isError: true }),
      made("other-tool", { id: "t3" }, 6, { name: "inspect_task" }),
      say("b", "assistant", "好了", 7),
      made("late", { id: "t3" }, 8, { name: "create_todo" }),
    ] as CairnMessage[],
    todos,
    new Set(),
  );
  expect([...placed.before].map(([id, tasks]) => [id, tasks.map((t) => t.id)])).toEqual([["b", ["t1"]]]);
  expect(placed.trailing.map((t) => t.id)).toEqual(["t3"]);
});

test("words said between two started tasks do not split them into two groups", () => {
  const todos = [todo("t1", "甲"), todo("t2", "乙")] as CairnTodo[];
  const messages = [made("d1", { id: "t1" }, 1), say("between", "assistant", "再派一个", 2), made("d2", { id: "t2" }, 3), say("end", "assistant", "都派出去了", 4)] as CairnMessage[];
  expect([...placeStartedTasks(messages, todos, new Set(["between"])).before].map(([id, t]) => [id, t.length])).toEqual([["end", 2]]);
});

test("thread-report messages after started tasks do not swallow the TaskGroup", () => {
  const todos = [todo("t1", "甲"), todo("t2", "乙")] as CairnTodo[];
  const messages = [
    made("d1", { id: "t1" }, 1),
    made("d2", { id: "t2" }, 2),
    say("rep-1", "system", { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "甲", line: "ok" }, 3),
    say("sum", "assistant", "Summary", 4),
  ] as CairnMessage[];
  expect([...placeStartedTasks(messages, todos, new Set()).before].map(([id, t]) => [id, t.map((x) => x.id)])).toEqual([["sum", ["t1", "t2"]]]);
});

test("every task phase has a label in Chinese", () => {
  for (const phase of PHASE_VALUES) expect([phase, /^[\u4e00-\u9fff]+$/.test(phaseLabel(phase))]).toEqual([phase, true]);
});

test("every agent Cairn manages has its own logo on a task row, except the three that publish none", () => {
  const bare = OAR_MANAGED_HARNESSES.map(({ id }) => id).filter((id) => !hasEngineMark(id));
  expect(bare.sort()).toEqual(["dim"]);
});

test("needs-answer and result-ready signs share the same ring, stroke, and strength in the task list", async () => {
  const app = await start(TWO, [
    todo("t1", "等待回答的问题", { phase: "needs_input", section: "needs_input" }),
    todo("t2", "结论待看的结果", { mode: "lookup", phase: "needs_input", section: "needs_input" }),
  ]);
  await app.waitFor("started-task-t2");
  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t2");
  expect(app.shows("task-help")).toBe(true);
  expect(app.shows("task-check-circle")).toBe(true);
  const helpBox = app.layout("task-help")!;
  const checkBox = app.layout("task-check-circle")!;
  expect([helpBox.width, helpBox.height]).toEqual([16, 16]);
  expect([checkBox.width, checkBox.height]).toEqual([16, 16]);
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.screenshot(`${shotDir}/9381-task-signs-parity.png`).catch(() => undefined);
});
