import { expect, test } from "nsh/test";
import {
  computeTaskSelectionActions,
  isTodoArchived,
  isTodoRunning,
  isTodoStartable,
  partitionSelectedForAction,
  toggleTaskSelection,
} from "../../src/lib/task-selection";

const runningTodo = { id: "t-run", section: "working", phase: "building", archivedAt: null };
const waitingTodo = { id: "t-wait", section: "needs_input", phase: "waiting", archivedAt: null };
const draftTodo = { id: "t-draft", section: "queued", phase: "draft", archivedAt: null };
const doneTodo = { id: "t-done", section: "resolved", phase: "done", archivedAt: null };
const archivedTodo = { id: "t-arch", section: "resolved", phase: "done", archivedAt: "2026-12-20T00:00:00Z" };

test("classifies archived, running, and startable todos", () => {
  expect(isTodoArchived(archivedTodo)).toBe(true);
  expect(isTodoArchived(runningTodo)).toBe(false);
  expect(isTodoRunning(runningTodo)).toBe(true);
  expect(isTodoRunning(waitingTodo)).toBe(false);
  expect(isTodoStartable(waitingTodo)).toBe(true);
  expect(isTodoStartable(draftTodo)).toBe(true);
  expect(isTodoStartable(runningTodo)).toBe(false);
  expect(isTodoStartable(doneTodo)).toBe(false);
  expect(isTodoStartable(archivedTodo)).toBe(false);
});

test("computes state-aware actions for single and mixed selections", () => {
  expect(computeTaskSelectionActions([])).toEqual([]);
  expect(computeTaskSelectionActions([runningTodo])).toEqual(["stop", "archive", "delete"]);
  expect(computeTaskSelectionActions([draftTodo])).toEqual(["start", "archive", "delete"]);
  expect(computeTaskSelectionActions([doneTodo])).toEqual(["archive", "delete"]);
  expect(computeTaskSelectionActions([archivedTodo])).toEqual(["restore", "delete"]);
  expect(computeTaskSelectionActions([runningTodo, draftTodo, archivedTodo])).toEqual([
    "start",
    "stop",
    "archive",
    "restore",
    "delete",
  ]);
});

test("partitions selected todos per action", () => {
  const mixed = [runningTodo, draftTodo, archivedTodo];
  expect(partitionSelectedForAction(mixed, "start").map((t) => t.id)).toEqual(["t-draft"]);
  expect(partitionSelectedForAction(mixed, "stop").map((t) => t.id)).toEqual(["t-run"]);
  expect(partitionSelectedForAction(mixed, "archive").map((t) => t.id)).toEqual(["t-run", "t-draft"]);
  expect(partitionSelectedForAction(mixed, "restore").map((t) => t.id)).toEqual(["t-arch"]);
  expect(partitionSelectedForAction(mixed, "delete").map((t) => t.id)).toEqual(["t-run", "t-draft", "t-arch"]);
});

test("toggles selection immutably", () => {
  const s1 = toggleTaskSelection(new Set(), "t-run");
  expect([...s1]).toEqual(["t-run"]);
  const s2 = toggleTaskSelection(s1, "t-draft");
  expect([...s2]).toEqual(["t-run", "t-draft"]);
  const s3 = toggleTaskSelection(s2, "t-run");
  expect([...s3]).toEqual(["t-draft"]);
});
