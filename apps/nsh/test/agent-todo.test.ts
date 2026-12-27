import { expect, test } from "nsh/test";
import {
  agentTodoFromRecords,
  normalizeAgentTodo,
  resolveAgentTodo,
  summarizeAgentTodo,
} from "../src/lib/agent-todo";

test("normalizeAgentTodo keeps valid todo, doing, and done items and drops invalid entries", () => {
  const normalized = normalizeAgentTodo([
    { text: "Inspect failing route", state: "done" },
    { text: "Wire native checklist view", state: "doing" },
    { text: "Verify macOS screenshots", state: "todo" },
    { text: "   ", state: "todo" },
    { text: "Unknown state", state: "blocked" },
    null,
  ]);
  expect(normalized).toEqual([
    { text: "Inspect failing route", state: "done" },
    { text: "Wire native checklist view", state: "doing" },
    { text: "Verify macOS screenshots", state: "todo" },
  ]);
});

test("summarizeAgentTodo counts states and identifies the active doing step", () => {
  const summary = summarizeAgentTodo([
    { text: "Step one", state: "done" },
    { text: "Step two", state: "doing" },
    { text: "Step three", state: "todo" },
  ]);
  expect(summary.total).toBe(3);
  expect(summary.done).toBe(1);
  expect(summary.doing).toBe(1);
  expect(summary.todo).toBe(1);
  expect(summary.activeIndex).toBe(1);
  expect(summary.activeItem).toEqual({ text: "Step two", state: "doing" });
});

test("agentTodoFromRecords extracts the latest checklist snapshot from OAR tool records", () => {
  const items = agentTodoFromRecords([
    {
      sessionId: "oar-1",
      runEpoch: 1,
      oarSeq: 1,
      globalSeq: 1,
      at: 1000,
      kind: "tool",
      payload: {
        name: "TodoWrite",
        todo: [{ text: "Old step", state: "doing" }],
      },
    },
    {
      sessionId: "oar-1",
      runEpoch: 1,
      oarSeq: 2,
      globalSeq: 2,
      at: 2000,
      kind: "tool",
      payload: {
        name: "TodoWrite",
        todo: [
          { text: "Old step", state: "done" },
          { text: "Current step", state: "doing" },
          { text: "Next step", state: "todo" },
        ],
      },
    },
  ]);
  expect(items).toEqual([
    { text: "Old step", state: "done" },
    { text: "Current step", state: "doing" },
    { text: "Next step", state: "todo" },
  ]);
  expect(resolveAgentTodo([], [{ text: "Fallback", state: "todo" }])).toEqual([
    { text: "Fallback", state: "todo" },
  ]);
});
