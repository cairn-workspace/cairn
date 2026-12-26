import { expect, test } from "nsh/test";
import { TOOL_CATALOGUE, resolveTool, toolLabel, type ToolId } from "../src/lib/work-trace-tools";
import { isRememberedStep } from "../src/lib/remembered-memory";
import { stepImagePath, type WorkStep } from "../src/lib/work-trace";

test("TOOL_CATALOGUE provides both English and Chinese labels, icon, mutates flag, and aliases for every tool id", () => {
  const ids = Object.keys(TOOL_CATALOGUE) as ToolId[];
  expect(ids.length).toBeGreaterThanOrEqual(25);
  for (const id of ids) {
    const entry = TOOL_CATALOGUE[id];
    expect(entry.id).toBe(id);
    expect(entry.aliases.length).toBeGreaterThan(0);
    expect(toolLabel(id, "en").trim().length).toBeGreaterThan(0);
    expect(toolLabel(id, "zh").trim().length).toBeGreaterThan(0);
    expect(typeof entry.mutates).toBe("boolean");
  }
  expect(resolveTool("search_history")).toEqual({
    toolId: "search-history",
    title: "Search History",
    icon: "search",
  });
  expect(resolveTool("mcp__cairn__search_history")).toEqual({
    toolId: "search-history",
    title: "Search History",
    icon: "search",
  });
  expect(toolLabel("search-history", "zh")).toBe("搜索历史对话");
});

test("step classifiers match on toolId independently of display title language", () => {
  const rememberedStep: WorkStep = {
    key: "r1",
    kind: "tool",
    toolId: "remembered",
    title: "记住了",
    input: JSON.stringify({ op: "create", path: "memory/a.md", text: "hi" }),
    detail: JSON.stringify({ memoryId: "m1" }),
    status: "done",
    icon: "sparkles",
  };
  expect(isRememberedStep(rememberedStep)).toBe(true);

  const imageStep: WorkStep = {
    key: "img1",
    kind: "tool",
    toolId: "read",
    title: "读取",
    command: "screenshots/demo.png",
    detail: "",
    status: "done",
    icon: "file",
  };
  expect(stepImagePath(imageStep)).toBe("screenshots/demo.png");
});
