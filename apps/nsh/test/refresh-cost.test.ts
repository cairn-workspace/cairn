import { expect, test } from "nsh/test";
import { keepUnchanged } from "../src/lib/keep-unchanged";
import { open } from "./open-app";

const NOW = Date.now();
const todo = (id: string, patch: Record<string, unknown> = {}) => ({
  id, projectId: null, title: `Task ${id}`, phase: "done", section: "resolved", seqNum: 1, v: 1, lastRunAt: NOW, phaseAt: NOW, ...patch,
});

test("a message with pictures is read once, however many pictures it has", async () => {
  const app = await open("./user-bubble-reads-entry.tsx", { platform: "macos", width: 700, height: 500 });
  await app.waitFor("attachment-stack");
  await app.press("count");
  expect(Number(app.texts("reads").join(""))).toBeLessThan(5);
});

test("a refresh that changes one task keeps every other object", () => {
  const before = { todos: [todo("a"), todo("b")], user: { id: "u" }, skills: ["x", "y"] };
  const same = JSON.parse(JSON.stringify(before)) as typeof before;
  expect(keepUnchanged(before, same)).toBe(before);

  const moved = JSON.parse(JSON.stringify({ ...before, todos: [todo("b", { v: 2 }), todo("a")] })) as typeof before;
  const after = keepUnchanged(before, moved);
  expect(after).toEqual(moved);
  expect(after.todos[1]).toBe(before.todos[0]);
  expect(after.todos[0]).not.toBe(before.todos[1]);
  expect(after.user).toBe(before.user);
  expect(after.skills).toBe(before.skills);

  const gone = keepUnchanged({ a: 1, b: undefined }, { a: 1 } as Record<string, unknown>);
  expect(Object.keys(gone)).toEqual(["a"]);
});

test("pointing at a task in the right panel asks the server for nothing", async () => {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap*": {
        status: 200,
        body: {
          teamId: "team", user: { id: "u1", name: "Alex Chen", locale: "zh" }, projects: [], todos: [todo("one")], archivedTodos: [], machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }], coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.press("right-toggle-btn");
  await app.waitUntil(() => app.texts().some((line) => line.startsWith("已完成")));
  if (!app.shows("task-row-one")) await app.press(`text:${app.texts().find((line) => line.startsWith("已完成"))}`);
  await app.waitFor("task-row-one");
  await app.hover("task-row-one");
  await app.waitFor("hover-todo");
  expect(app.requests().filter((r) => r.url.includes("todos/one"))).toEqual([]);
});
