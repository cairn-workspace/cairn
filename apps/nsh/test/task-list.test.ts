import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import { mergeState, rowDetail, taskStanding, taskTone } from "../src/lib/task-standing";
import { drawStateSign, type SignState, signOf } from "../src/ui/state-sign";
import { bootstrapData } from "../src/store/app-store/state";
import { tasksByGroup, tasksUnderWay } from "../src/store/app-store/projects";

const todo = (over: Partial<CairnTodo>): CairnTodo => ({ id: "t", title: "修复登录", ...over }) as CairnTodo;

test("each thing the owner has to do has its own words", () => {
  expect(taskStanding(todo({ phase: "needs_input", section: "needs_input" }))).toBe("待回答");
  expect(taskStanding(todo({ phase: "confirm", section: "needs_input" }))).toBe("待确认");
  expect(taskStanding(todo({ mode: "lookup", phase: "needs_input", section: "needs_input" }))).toBe("结论待看");
  expect(taskStanding(todo({ phase: "waiting_merge", section: "needs_input", hasChanges: true }))).toBe("待合并");
});

test("a task that asked while still building waits for the answer, it is not running", () => {
  const asked = todo({ phase: "building", section: "needs_input" });
  expect(taskStanding(asked)).toBe("待回答");
  expect(taskTone(asked)).toBe("waiting");
});

test("a row in the task list names its project and leaves out what its heading already says", () => {
  const hourAgo = Date.now() - 3_700_000;
  expect(rowDetail(todo({ phase: "waiting_merge", section: "needs_input" }), "cairn")).toBe("cairn · 待合并");
  expect(rowDetail(todo({ phase: "building", section: "working" }), "cairn")).toBe("cairn");
  expect(rowDetail(todo({ phase: "planning", section: "working" }), "cairn")).toBe("cairn · 规划中");
  expect(rowDetail(todo({ phase: "failed", section: "failed", lastRunAt: hourAgo }), "cairn")).toBe("cairn · 失败 · 1 小时前");
  expect(rowDetail(todo({ phase: "done", section: "resolved", lastRunAt: hourAgo }), "")).toBe("1 小时前");
  expect(rowDetail(todo({ phase: "building", section: "working" }), "")).toBe("运行中");
  expect(rowDetail(todo({ phase: "done", section: "resolved", hasChanges: true, lastRunAt: hourAgo }), "cairn")).toBe("cairn · 有改动 · 1 小时前");
  expect(rowDetail(todo({ phase: "stopped", section: "stopped", lastRunAt: hourAgo }), "cairn")).toBe("cairn · 1 小时前");
});

test("waiting_merge renders the sign of every task that waits for the owner, stuck conflict renders x-circle, and every task is in one of three groups", () => {
  expect(signOf(todo({ phase: "waiting_merge", section: "needs_input" }))).toEqual({ state: "help", tone: "waiting" });
  expect(signOf(todo({ phase: "needs_input", section: "needs_input" }))).toEqual({ state: "help", tone: "waiting" });
  expect(signOf(todo({ mode: "lookup", phase: "needs_input", section: "needs_input" }))).toEqual({ state: "check-circle", tone: "waiting" });
  expect(signOf(todo({ phase: "waiting_merge", section: "needs_input", ship: { state: "shipping", at: 1 } }))).toEqual({ state: "turning", tone: "muted" });
  expect(signOf(todo({ phase: "waiting_merge", section: "needs_input", mergeConflict: { state: "stuck", files: [], reason: "conflict" } }))).toEqual({ state: "x-circle", tone: "error" });

  const counts = tasksUnderWay([
    todo({ id: "w1", phase: "building", section: "working" }),
    todo({ id: "n1", phase: "needs_input", section: "needs_input" }),
    todo({ id: "f1", phase: "failed", section: "failed" }),
    todo({ id: "u1", phase: "todo", section: "up_next" }),
  ]);
  expect(counts).toEqual({ working: 1, waiting: 1, failed: 1, upNext: 1 });

  const prev = bootstrapData();
  try {
    bootstrapData.set({
      projects: [],
      todos: [
        todo({ id: "ask-1", phase: "needs_input", section: "needs_input", lastRunAt: 100 }),
        todo({ id: "fail-1", phase: "failed", section: "failed", lastRunAt: 400 }),
        todo({ id: "next-1", phase: "todo", section: "up_next" }),
        todo({ id: "work-1", phase: "building", section: "working", lastRunAt: 100 }),
        todo({ id: "done-1", phase: "done", section: "resolved", lastRunAt: 200 }),
        todo({ id: "stop-1", phase: "stopped", section: "stopped", lastRunAt: 300 }),
      ],
      archivedTodos: [todo({ id: "arch-1", phase: "done", archivedAt: 900 })],
    } as never);
    const sections = tasksByGroup();
    expect(sections.map((group) => [group.id, group.items.map((x) => x.id)])).toEqual([
      ["needs_you", ["fail-1", "ask-1"]],
      ["in_progress", ["work-1", "next-1"]],
      ["completed", ["stop-1", "done-1", "arch-1"]],
    ]);
  } finally {
    bootstrapData.set(prev);
  }
});

test("archived todos use done tone, closed standing, omit redundant standing, and age from archivedAt", () => {
  const twoHoursAgo = Date.now() - 2 * 3_600_000 - 60_000;
  const twoDaysAgo = Date.now() - 2 * 86_400_000 - 60_000;
  const archivedFromWorking = todo({
    phase: "building",
    section: "working",
    archivedAt: twoHoursAgo,
    lastRunAt: twoDaysAgo,
    waitingOn: { on: "machine", retryAt: null },
  });
  expect(taskTone(archivedFromWorking)).toBe("done");
  expect(taskTone(todo({ phase: "failed", section: "failed", archivedAt: twoHoursAgo }))).toBe("done");
  expect(taskStanding(archivedFromWorking)).toBe("已完成");
  expect(rowDetail(archivedFromWorking, "cairn")).toBe("cairn · 2 小时前");
  expect(rowDetail(archivedFromWorking, "")).toBe("2 小时前");

  const fallbackToLastRun = todo({
    phase: "done",
    section: "archived",
    archivedAt: null,
    lastRunAt: twoHoursAgo,
    phaseAt: twoDaysAgo,
  });
  expect(rowDetail(fallbackToLastRun, "cairn")).toBe("cairn · 2 小时前");

  const fallbackToPhaseAt = todo({
    phase: "done",
    section: "archived",
    archivedAt: null,
    lastRunAt: null,
    phaseAt: twoHoursAgo,
  });
  expect(rowDetail(fallbackToPhaseAt, "")).toBe("2 小时前");
});

test("tasksByGroup sorts archived tasks by archivedAt descending before lastRunAt", () => {
  const prev = bootstrapData();
  try {
    bootstrapData.set({
      projects: [],
      todos: [],
      archivedTodos: [
        todo({
          id: "older-archive-newer-run",
          archivedAt: "2026-12-20T01:00:00Z",
          lastRunAt: "2026-12-28T12:00:00Z",
        }),
        todo({
          id: "newer-archive-older-run",
          archivedAt: "2026-12-28T10:00:00Z",
          lastRunAt: "2026-12-01T00:00:00Z",
        }),
      ],
    } as never);
    const archivedSection = tasksByGroup().find((s) => s.id === "completed");
    expect(archivedSection?.items.map((item) => item.id)).toEqual([
      "newer-archive-older-run",
      "older-archive-newer-run",
    ]);
  } finally {
    bootstrapData.set(prev);
  }
});

test("retired queued ship state is ignored while shipping and failed remain active", () => {
  const legacyQueued = todo({
    phase: "waiting_merge",
    section: "needs_input",
    ship: JSON.parse('{"state":"queued","ahead":2}'),
  });
  expect(mergeState(legacyQueued)).toBe(null);
  expect(taskTone(legacyQueued)).toBe("waiting");
  expect(taskStanding(legacyQueued)).toBe("待合并");
  expect(signOf(legacyQueued)).toEqual({ state: "help", tone: "waiting" });

  const shipping = todo({
    phase: "waiting_merge",
    section: "needs_input",
    ship: { state: "shipping" } as CairnTodo["ship"],
  });
  expect(mergeState(shipping)).toBe("shipping");
  expect(taskTone(shipping)).toBe("running");
  expect(taskStanding(shipping)).toBe("正在合并");
  expect(signOf(shipping)).toEqual({ state: "turning", tone: "muted" });

  const failed = todo({
    phase: "waiting_merge",
    section: "needs_input",
    ship: { state: "failed" } as CairnTodo["ship"],
  });
  expect(mergeState(failed)).toBe("failed");
  expect(taskStanding(failed)).toBe("合并没成功");
});

test("every settled task sign draws the same ring, stroke width, and full colour strength", () => {
  const states: SignState[] = ["help", "check-circle", "x-circle", "minus-circle"];
  for (const state of states) {
    const strokes: { width: number; alpha: number; hasPath: boolean }[] = [];
    const arcs: number[] = [];
    const ctx = {
      strokeStyle: "",
      lineJoin: "",
      lineCap: "",
      lineWidth: 0,
      globalAlpha: 0,
      save() {},
      restore() {},
      scale() {},
      translate() {},
      beginPath() {},
      arc(_x: number, _y: number, r: number) {
        arcs.push(r);
      },
      stroke(path?: unknown) {
        strokes.push({ width: this.lineWidth, alpha: this.globalAlpha, hasPath: path !== undefined });
      },
    };
    drawStateSign(ctx as never, { width: 16, height: 16 }, state, "#d97706", 1);
    expect([state, arcs]).toEqual([state, [5.4]]);
    expect([state, strokes]).toEqual([
      state,
      [
        { width: 1.3, alpha: 1, hasPath: false },
        { width: 1.5, alpha: 1, hasPath: true },
      ],
    ]);
  }
});
