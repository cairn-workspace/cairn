import { expect, test } from "nsh/test";
import type { RightPanelTab } from "../../src/api/types";
import { KEEP_ALIVE_TAB_LIMIT, isKeepAliveTabKind, reconcileKeepAliveTabIds } from "../../src/lib/right-tab-keepalive";

const tabOf = (id: string, kind: RightPanelTab["kind"]): RightPanelTab => ({ id, kind, title: id });

test("reconcileKeepAliveTabIds preserves recency, unmounts closed tabs, and evicts LRU inactive tab at cap", () => {
  expect(KEEP_ALIVE_TAB_LIMIT).toBe(8);
  expect(isKeepAliveTabKind("output-preview")).toBe(true);
  expect(isKeepAliveTabKind("app")).toBe(true);
  expect(isKeepAliveTabKind("browser")).toBe(true);
  expect(isKeepAliveTabKind("terminal")).toBe(true);
  expect(isKeepAliveTabKind("tasks")).toBe(false);
  expect(isKeepAliveTabKind("outputs")).toBe(false);

  const openTabs: RightPanelTab[] = [
    tabOf("t1", "output-preview"),
    tabOf("t2", "app"),
    tabOf("t3", "browser"),
    tabOf("t4", "terminal"),
    tabOf("t5", "output-preview"),
    tabOf("t6", "output-preview"),
    tabOf("t7", "output-preview"),
    tabOf("t8", "output-preview"),
    tabOf("t9", "output-preview"),
    tabOf("tasks", "tasks"),
  ];
  let mounted: string[] = [];
  for (const id of ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]) {
    mounted = reconcileKeepAliveTabIds(mounted, openTabs, id);
  }
  expect(mounted).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]);
  mounted = reconcileKeepAliveTabIds(mounted, openTabs, "tasks");
  expect(mounted).toEqual(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]);
  mounted = reconcileKeepAliveTabIds(mounted, openTabs, "t1");
  expect(mounted).toEqual(["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t1"]);
  mounted = reconcileKeepAliveTabIds(mounted, openTabs, "t9");
  expect(mounted).toEqual(["t3", "t4", "t5", "t6", "t7", "t8", "t1", "t9"]);
  mounted = reconcileKeepAliveTabIds(mounted, openTabs.filter((t) => t.id !== "t1"), "t9");
  expect(mounted).not.toContain("t1");
  expect(mounted.length).toBe(7);
});
