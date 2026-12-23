import { expect, test } from "nsh/test";
import { rowTop, wholeRowsHeight } from "../src/lib/option-list";
import { buildSearchItems } from "../src/lib/search-items";

const metrics = { row: 36, divider: 17, pad: 8, heading: (group: string) => (group.startsWith("操作：") ? 0 : 28) };
const rows = (...groups: [string, number][]) => groups.flatMap(([group, n]) => Array.from({ length: n }, () => ({ group })));

test("a list ends under a whole row, never through one or on a lone heading", () => {
  const list = rows(["操作：复制", 3], ["操作：输入", 4], ["等你处理", 3], ["最近", 6]);
  for (let most = 60; most < 700; most += 7) {
    const height = wholeRowsHeight(list, most, metrics);
    const ends = list.map((_, i) => rowTop(list, i, metrics) + 36 + 8);
    expect(ends.includes(height)).toBe(true);
    expect(height <= most || height === ends[0]).toBe(true);
  }
  expect(wholeRowsHeight(list, 304, metrics)).toBe(8 + 3 * 36 + 17 + 4 * 36 + 8);
  expect(wholeRowsHeight([], 304, metrics)).toBe(0);
});

test("a task that waits for the owner names its project, and says more only when it is more than waiting", () => {
  const todo = { projectId: "p1", section: "needs_input", phase: "waiting" };
  const items = buildSearchItems({
    todos: [
      { ...todo, id: "a", title: "甲" },
      { ...todo, id: "b", title: "乙", projectId: null },
      { ...todo, id: "c", title: "丙", hasChanges: true },
      { ...todo, id: "d", title: "丁", phase: "waiting_merge", ship: { state: "failed" } },
    ] as never,
    projects: [{ id: "p1", name: "offer" }] as never,
    scope: "tasks",
    searching: false,
    inTask: false,
  });
  expect(items.map((i) => i.group)).toEqual(["等你处理", "等你处理", "等你处理", "等你处理"]);
  expect(items.map((i) => i.detail)).toEqual(["offer", "", "offer · 有改动", "offer · 合并没成功"]);
});
