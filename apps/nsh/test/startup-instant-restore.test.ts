import { expect, test } from "nsh/test";
import type { CairnBootstrap } from "../src/api/types";
import { hostCacheKey, reconcileActiveView } from "../src/lib/offline-cache";

const sampleBootstrap: CairnBootstrap = {
  teamId: "t1",
  projects: [{ id: "p1", name: "cairn" }],
  todos: [
    { id: "w1", title: "active task", projectId: "p1" },
    { id: "w2", title: "archived task", projectId: "p1", archivedAt: "2026-12-20T00:00:00Z" },
  ],
  machines: [],
  chiefThreads: [],
};

test("hostCacheKey keeps this-computer stable across port changes", () => {
  expect(hostCacheKey({ source: "this-computer", url: "" })).toBe("this-computer");
  expect(hostCacheKey({ source: "this-computer", url: "http://127.0.0.1:43123" })).toBe("this-computer");
  expect(hostCacheKey({ source: "paired", url: "https://cairn.example.com" })).toBe("https://cairn.example.com");
});

test("reconcileActiveView restores valid views and falls back when removed or archived", () => {
  expect(reconcileActiveView(null, sampleBootstrap)).toEqual({ kind: "coordinator" });
  expect(reconcileActiveView({ kind: "coordinator" }, sampleBootstrap)).toEqual({ kind: "coordinator" });
  expect(reconcileActiveView({ kind: "project", projectId: "p1" }, sampleBootstrap)).toEqual({ kind: "project", projectId: "p1" });
  expect(reconcileActiveView({ kind: "project", projectId: "missing" }, sampleBootstrap)).toEqual({ kind: "coordinator" });
  expect(reconcileActiveView({ kind: "worker", todoId: "w1", projectId: null }, sampleBootstrap)).toEqual({
    kind: "worker",
    todoId: "w1",
    projectId: "p1",
  });
  expect(reconcileActiveView({ kind: "worker", todoId: "w2", projectId: "p1" }, sampleBootstrap)).toEqual({ kind: "coordinator" });
  expect(reconcileActiveView({ kind: "worker", todoId: "missing", projectId: "p1" }, sampleBootstrap)).toEqual({ kind: "coordinator" });
});
