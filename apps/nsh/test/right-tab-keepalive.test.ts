import { expect, test } from "nsh/test";
import {
  activateRightTab,
  activeRightTabId,
  activeRightTabObj,
  addRightTab,
  closeRightTab,
  launchComputerScreen,
  openNewTab,
  openTaskTab,
  pruneVisitedRightTabs,
  rightOpen,
  rightTabs,
  toggleRightPanel,
  visitedRightTabIds,
} from "../src/store/app-store";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertInvariants(stepLabel: string) {
  const tabs = rightTabs();
  const ids = new Set(tabs.map((tab) => tab.id));
  const visited = visitedRightTabIds();

  for (const id of visited) {
    if (!ids.has(id)) {
      throw new Error(`[${stepLabel}] visited leaked removed tab id: ${id}`);
    }
  }
  if (tabs.length === 0) {
    expect(visited.size).toBe(0);
    expect(rightOpen()).toBe(false);
    expect(activeRightTabId()).toBe("");
    return;
  }
  if (rightOpen()) {
    const active = activeRightTabObj();
    expect(active).not.toBeNull();
    expect(visited.has(active!.id)).toBe(true);
  }
}

test("right-tab visited keep-alive preserves invariants across 250 seeded randomized interleavings", () => {
  const rand = mulberry32(0x5a7f_2026);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

  // Start clean with a single initial tasks tab and panel closed.
  rightTabs.set([{ id: "tab-tasks", kind: "tasks", title: "Tasks" }]);
  activeRightTabId.set("tab-tasks");
  rightOpen.set(false);
  visitedRightTabIds.set(new Set());
  assertInvariants("init");

  const todos = [
    { id: "todo-a", title: "Task A", projectId: "p1" },
    { id: "todo-b", title: "Task B", projectId: "p1" },
  ];
  const computers = [
    { id: "comp-1", title: "Mac mini" },
    { id: "comp-2", title: "Linux box" },
  ];
  const tabKinds = ["tasks", "outputs", "memory", "computers", "browser"] as const;

  for (let step = 0; step < 250; step += 1) {
    const roll = rand();
    if (roll < 0.14) {
      toggleRightPanel();
      assertInvariants(`step-${step}:toggle`);
    } else if (roll < 0.30) {
      addRightTab(pick(tabKinds));
      assertInvariants(`step-${step}:add`);
    } else if (roll < 0.42) {
      openNewTab();
      assertInvariants(`step-${step}:new-tab`);
    } else if (roll < 0.56) {
      openTaskTab(pick(todos));
      assertInvariants(`step-${step}:open-task`);
    } else if (roll < 0.68) {
      const comp = pick(computers);
      launchComputerScreen(comp.id, comp.title);
      assertInvariants(`step-${step}:launch-computer`);
    } else if (roll < 0.80) {
      const tabs = rightTabs();
      if (tabs.length > 0) activateRightTab(pick(tabs).id);
      assertInvariants(`step-${step}:activate`);
    } else if (roll < 0.92) {
      const tabs = rightTabs();
      if (tabs.length > 0) closeRightTab(pick(tabs).id);
      assertInvariants(`step-${step}:close`);
    } else {
      // Simulate workspace switch dropping task-thread tabs and pruning visited/active state.
      rightTabs.update((tabs) => tabs.filter((tab) => tab.kind !== "task-thread"));
      pruneVisitedRightTabs();
      assertInvariants(`step-${step}:workspace-reset`);
    }
  }
});
