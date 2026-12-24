import { expect, test } from "nsh/test";
import type { CairnMachine, CairnTodo } from "../src/api/types";
import {
  findOfflineWorkerMachine,
  formatHandoffError,
  normalizeHandoffTargets,
} from "../src/lib/machine-handoff";

const machines: CairnMachine[] = [
  { id: "m-offline", name: "MacBook Pro", online: false },
  { id: "m-online-1", name: "Mac Studio", online: true },
  { id: "m-online-2", name: "Linux Runner", online: true },
];

const baseTodo: CairnTodo = {
  id: "t1",
  title: "Deploy worker",
  oarSessionId: "oar-1",
  phase: "running",
  execution: { machineId: "m-offline", runtime: "claude" },
};

test("detects offline original machine for an active worker todo", () => {
  const found = findOfflineWorkerMachine(baseTodo, machines);
  expect(found?.id).toBe("m-offline");
});

test("returns null when original machine is online, missing, or todo is finished", () => {
  expect(
    findOfflineWorkerMachine(
      { ...baseTodo, execution: { machineId: "m-online-1" } },
      machines,
    ),
  ).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, oarSessionId: null }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, phase: "done" }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, phase: "stopped" }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, phase: "closed" }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, phase: "failed" }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, archivedAt: 1700000000 }, machines)).toBe(null);
  expect(findOfflineWorkerMachine({ ...baseTodo, execution: { machineId: "m-unknown" } }, machines)).toBe(null);
});

test("normalizes handoff targets by deduplicating and excluding current offline machine", () => {
  const result = normalizeHandoffTargets(
    [
      { machineId: "m-offline", name: "MacBook Pro" },
      { machineId: "m-online-1", name: "Mac Studio" },
      { machineId: "m-online-1", name: "Mac Studio" },
      { machineId: "", name: "Empty ID" },
      { machineId: "m-online-2", name: "Linux Runner" },
    ],
    "m-offline",
  );
  expect(result).toEqual([
    { machineId: "m-online-1", name: "Mac Studio" },
    { machineId: "m-online-2", name: "Linux Runner" },
  ]);
});

test("formats handoff errors with target machine name and error detail", () => {
  expect(formatHandoffError("Mac Studio", new Error("HTTP 409: workspace unreachable"))).toBe(
    "换到 Mac Studio 失败：HTTP 409: workspace unreachable",
  );
  expect(formatHandoffError("Mac Studio", "")).toBe("换到 Mac Studio 失败，请重试");
});
