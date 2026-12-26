import { expect, test } from "nsh/test";
import { toolTitle } from "../src/lib/trace-text";
import { describeTool } from "../src/lib/work-trace-tools";
import {
  isRememberedStep,
  rememberedMetaOf,
  resolveRememberedMemoryId,
} from "../src/lib/remembered-memory";
import type { WorkStep } from "../src/lib/work-trace";

test("maps memory_write and save_memory to Remembered with sparkles icon", () => {
  expect(describeTool("memory_write")).toEqual({ tool: "remember", title: "Remembered", icon: "sparkles" });
  expect(describeTool("save_memory")).toEqual({ tool: "remember", title: "Remembered", icon: "sparkles" });
  expect(toolTitle(describeTool("memory_write"), "zh")).toBe("记住了");
  expect(toolTitle(describeTool("memory_write"), "en")).toBe("Remembered");
});

test("extracts memoryId, path, and single-line preview from a completed memory_write step", () => {
  const step: WorkStep = {
    key: "m1",
    kind: "tool",
    tool: "remember",
    title: "Remembered",
    command: "memory/preferences.md",
    input: JSON.stringify({
      op: "create",
      path: "memory/preferences.md",
      text: "# Preferences\n- Always use pnpm instead of npm.\n",
    }),
    detail: JSON.stringify({
      memoryId: "mem_abc123",
      path: "memory/preferences.md",
      version: "v1",
      changed: true,
    }),
    status: "done",
    icon: "sparkles",
  };

  expect(isRememberedStep(step)).toBe(true);
  expect(rememberedMetaOf(step)).toEqual({
    memoryId: "mem_abc123",
    path: "memory/preferences.md",
    preview: "Preferences · Always use pnpm instead of npm.",
  });
});

test("excludes delete operations and failed or running steps from undoable remembered rows", () => {
  const deleted: WorkStep = {
    key: "m2",
    kind: "tool",
    tool: "remember",
    title: "Remembered",
    input: JSON.stringify({ op: "delete", path: "memory/old.md" }),
    detail: JSON.stringify({ path: "memory/old.md", deleted: true }),
    status: "done",
    icon: "sparkles",
  };
  const running: WorkStep = {
    key: "m3",
    kind: "tool",
    tool: "remember",
    title: "Remembered",
    input: JSON.stringify({ op: "create", path: "memory/a.md", text: "hi" }),
    detail: "",
    status: "running",
    icon: "sparkles",
  };
  const failed: WorkStep = {
    key: "m4",
    kind: "tool",
    tool: "remember",
    title: "Remembered",
    input: JSON.stringify({ op: "create", path: "memory/a.md", text: "hi" }),
    detail: "error",
    status: "failed",
    icon: "sparkles",
  };

  expect(isRememberedStep(deleted)).toBe(false);
  expect(rememberedMetaOf(deleted)).toBeNull();
  expect(rememberedMetaOf(running)).toBeNull();
  expect(rememberedMetaOf(failed)).toBeNull();
});

test("resolves memoryId directly or by matching path in loaded memories", () => {
  expect(
    resolveRememberedMemoryId(
      { memoryId: "mem_direct", path: "memory/a.md", preview: "A" },
      [],
    ),
  ).toBe("mem_direct");

  expect(
    resolveRememberedMemoryId(
      { memoryId: null, path: "memory/prefs.md", preview: "Prefs" },
      [
        { id: "mem_1", path: "MEMORY.md", title: "MEMORY.md" },
        { id: "mem_2", path: "memory/prefs.md", title: "prefs.md" },
      ],
    ),
  ).toBe("mem_2");
});
