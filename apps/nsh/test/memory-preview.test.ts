import { expect, test } from "nsh/test";
import { memoryPreview } from "../src/lib/memory-preview";

test("a memory's preview is one plain line, without list marks, links or its own title", () => {
  expect(memoryPreview("- [发布流程](ship.md) — 先跑检查\n- [测试](t.md) — 用独立配置", "MEMORY.md")).toBe("发布流程 — 先跑检查");
  expect(memoryPreview("# 发布走队列\n\n**先**跑 `preflight`", "发布走队列")).toBe("先跑 preflight");
  expect(memoryPreview("不要力推 main。细节：先读规则", "不要力推 main")).toBe("细节：先读规则");
  expect(memoryPreview("---\nname: a\n---\n1. 第一条", "a")).toBe("第一条");
  expect(memoryPreview("标题", "标题")).toBe("");
});
