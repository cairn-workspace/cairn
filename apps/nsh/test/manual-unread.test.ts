import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import {
  DEFAULT_SIDEBAR_LIST_OPTIONS,
  filterSidebarTodos,
  groupSidebarTodosByStatus,
  isDefaultSidebarListOptions,
  parseManualUnreadIds,
  parseSidebarListOptions,
  toggleSidebarStateList,
} from "../src/lib/sidebar-list-options";

const DAY_MS = 86_400_000;
const NOW = 1_800_000_000_000;

const sectionOf = (t: CairnTodo) => t.section ?? "working";

const mkTodo = (id: string, over: Partial<CairnTodo> = {}): CairnTodo => ({
  id,
  title: `Task ${id}`,
  projectId: "p1",
  section: "working",
  phase: "building",
  ...over,
});

test("parseSidebarListOptions falls back to defaults for null or malformed JSON", () => {
  expect(parseSidebarListOptions(null)).toEqual(DEFAULT_SIDEBAR_LIST_OPTIONS);
  expect(parseSidebarListOptions("not-json")).toEqual(DEFAULT_SIDEBAR_LIST_OPTIONS);
  expect(isDefaultSidebarListOptions(DEFAULT_SIDEBAR_LIST_OPTIONS)).toBe(true);
});

test("parseSidebarListOptions sanitizes valid custom options", () => {
  const parsed = parseSidebarListOptions(
    JSON.stringify({
      groupBy: "status",
      projectId: "p2",
      states: ["needs_input", "resolved", "invalid"],
      hideFinishedAfterDays: 7,
    }),
  );
  expect(parsed).toEqual({
    groupBy: "status",
    projectId: "p2",
    states: ["needs_input", "resolved"],
    hideFinishedAfterDays: 7,
  });
  expect(isDefaultSidebarListOptions(parsed)).toBe(false);
});

test("filterSidebarTodos filters by project, states, and hideFinishedAfterDays", () => {
  const todos = [
    mkTodo("t1", { projectId: "p1", section: "working" }),
    mkTodo("t2", { projectId: "p2", section: "needs_input" }),
    mkTodo("t3", { projectId: "p1", section: "resolved", lastRunAt: NOW - 2 * DAY_MS }),
    mkTodo("t4", { projectId: "p1", section: "resolved", lastRunAt: NOW - 10 * DAY_MS }),
    mkTodo("t5", { projectId: "p1", section: "failed" }),
  ];

  expect(
    filterSidebarTodos(todos, DEFAULT_SIDEBAR_LIST_OPTIONS, sectionOf, NOW).map((t) => t.id),
  ).toEqual(["t1", "t2"]);

  expect(
    filterSidebarTodos(
      todos,
      {
        groupBy: "project",
        projectId: "p1",
        states: ["working", "resolved", "failed"],
        hideFinishedAfterDays: 7,
      },
      sectionOf,
      NOW,
    ).map((t) => t.id),
  ).toEqual(["t1", "t3", "t5"]);
});

test("groupSidebarTodosByStatus orders buckets in canonical status priority", () => {
  const todos = [
    mkTodo("t1", { section: "resolved" }),
    mkTodo("t2", { section: "working" }),
    mkTodo("t3", { section: "needs_input" }),
    mkTodo("t4", { section: "failed" }),
  ];
  const groups = groupSidebarTodosByStatus(todos, sectionOf);
  expect(groups.map((g) => [g.id, g.items.map((t) => t.id)])).toEqual([
    ["needs_input", ["t3"]],
    ["working", ["t2"]],
    ["failed", ["t4"]],
    ["resolved", ["t1"]],
  ]);
});

test("toggleSidebarStateList toggles states while preventing an empty state selection", () => {
  expect(toggleSidebarStateList(["needs_input", "working"], "resolved")).toEqual([
    "needs_input",
    "working",
    "resolved",
  ]);
  expect(toggleSidebarStateList(["needs_input", "working"], "working")).toEqual(["needs_input"]);
  expect(toggleSidebarStateList(["needs_input"], "needs_input")).toEqual(["needs_input"]);
});

test("parseManualUnreadIds deduplicates valid non-empty string IDs", () => {
  expect(parseManualUnreadIds(null)).toEqual([]);
  expect(parseManualUnreadIds("bad")).toEqual([]);
  expect(parseManualUnreadIds(JSON.stringify(["t1", "", 42, "t2", "t1"]))).toEqual(["t1", "t2"]);
});
