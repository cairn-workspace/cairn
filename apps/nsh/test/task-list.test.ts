import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import { rowDetail, taskStanding, taskTone } from "../src/lib/task-standing";

const todo = (over: Partial<CairnTodo>): CairnTodo => ({ id: "t", title: "修复登录", ...over }) as CairnTodo;

test("each thing the owner has to do has its own words", () => {
  expect(taskStanding(todo({ phase: "needs_input", section: "needs_input" }))).toBe("待回答");
  expect(taskStanding(todo({ phase: "confirm", section: "needs_input" }))).toBe("待确认");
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
  expect(rowDetail(todo({ phase: "failed", section: "failed", lastRunAt: hourAgo }), "cairn")).toBe("cairn · 1 小时前");
  expect(rowDetail(todo({ phase: "done", section: "resolved", lastRunAt: hourAgo }), "")).toBe("1 小时前");
  expect(rowDetail(todo({ phase: "building", section: "working" }), "")).toBe("运行中");
});

test("archived tasks show archived standing, done tone, and relative age from archivedAt with fallbacks", () => {
  const hourAgo = Date.now() - 3_700_000;
  const twoDaysAgo = Date.now() - 48 * 3_600_000;

  const archivedDone = todo({ phase: "done", section: "archived", archivedAt: hourAgo, lastRunAt: twoDaysAgo });
  expect(taskStanding(archivedDone)).toBe("已归档");
  expect(taskTone(archivedDone)).toBe("done");
  expect(rowDetail(archivedDone, "cairn")).toBe("cairn · 1 小时前");

  const archivedPriorResolved = todo({ phase: "done", section: "resolved", archivedAt: hourAgo, lastRunAt: twoDaysAgo });
  expect(taskStanding(archivedPriorResolved)).toBe("已归档");
  expect(taskTone(archivedPriorResolved)).toBe("done");
  expect(rowDetail(archivedPriorResolved, "cairn")).toBe("cairn · 1 小时前");

  const archivedPriorMerge = todo({
    phase: "waiting_merge",
    section: "needs_input",
    hasChanges: true,
    archivedAt: hourAgo,
    lastRunAt: twoDaysAgo,
  });
  expect(taskStanding(archivedPriorMerge)).toBe("已归档");
  expect(taskTone(archivedPriorMerge)).toBe("done");
  expect(rowDetail(archivedPriorMerge, "cairn")).toBe("cairn · 1 小时前");

  const legacyClosed = todo({ phase: "closed", section: "closed", lastRunAt: hourAgo });
  expect(taskStanding(legacyClosed)).toBe("已归档");
  expect(taskTone(legacyClosed)).toBe("done");
  expect(rowDetail(legacyClosed, "cairn")).toBe("cairn · 1 小时前");

  expect(rowDetail(todo({ phase: "done", section: "archived", phaseAt: hourAgo }), "")).toBe("1 小时前");
  expect(rowDetail(todo({ phase: "done", section: "archived" }), "")).toBe("已归档");
});
