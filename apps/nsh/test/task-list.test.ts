import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import { rowDetail, taskStanding, taskTone } from "../src/lib/task-standing";

const todo = (over: Partial<CairnTodo>): CairnTodo => ({ id: "t", title: "修复登录", ...over }) as CairnTodo;

test("each thing the owner has to do has its own words", () => {
  expect(taskStanding(todo({ phase: "needs_input", section: "needs_input" }))).toBe("待回答");
  expect(taskStanding(todo({ phase: "confirm", section: "needs_input" }))).toBe("待确认");
  expect(taskStanding(todo({ phase: "waiting_merge", section: "needs_input", hasChanges: true }))).toBe("等你确认 · 有改动");
});

test("a task that asked while still building waits for the answer, it is not running", () => {
  const asked = todo({ phase: "building", section: "needs_input" });
  expect(taskStanding(asked)).toBe("待回答");
  expect(taskTone(asked)).toBe("waiting");
});

test("a row in the task list names its project and leaves out what its heading already says", () => {
  const hourAgo = Date.now() - 3_700_000;
  expect(rowDetail(todo({ phase: "waiting_merge", section: "needs_input" }), "cairn")).toBe("cairn · 等你确认");
  expect(rowDetail(todo({ phase: "building", section: "working" }), "cairn")).toBe("cairn");
  expect(rowDetail(todo({ phase: "planning", section: "working" }), "cairn")).toBe("cairn · 规划中");
  expect(rowDetail(todo({ phase: "failed", section: "failed", lastRunAt: hourAgo }), "cairn")).toBe("cairn · 1 小时前");
  expect(rowDetail(todo({ phase: "done", section: "resolved", lastRunAt: hourAgo }), "")).toBe("1 小时前");
  expect(rowDetail(todo({ phase: "building", section: "working" }), "")).toBe("运行中");
});
