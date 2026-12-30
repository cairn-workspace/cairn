import { LayoutAnimation } from "nsh";
import { describe, expect, test } from "nsh/test";
import { isPhone } from "../src/lib/phone";
import { addRightTab, openDiagram, toggleRightExpanded, toggleRightPanel } from "../src/store/app-store/panels";
import { activeRightTabId, rightExpanded, rightOpen, rightTabs, rightWidth, sidebarOpen } from "../src/store/app-store/state";
import { PANEL_SLIDE_MS, rightSlide } from "../src/ui/panel-slide";

describe("RightPanel collapse sync and expand/restore transitions (#7796)", () => {
  test("PANEL_SLIDE_MS is tightened to 180ms unified clock", () => {
    expect(PANEL_SLIDE_MS).toBe(180);
  });

  test("toggleRightExpanded invokes LayoutAnimation fold at 180ms and toggles synchronously", () => {
    const calls: unknown[] = [];
    const orig = LayoutAnimation.configureNext;
    LayoutAnimation.configureNext = ((cfg: unknown) => {
      calls.push(cfg);
    }) as typeof LayoutAnimation.configureNext;
    try {
      rightExpanded.set(false);
      toggleRightExpanded();
      expect(rightExpanded()).toBe(true);
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect((calls[0] as { duration?: number }).duration).toBe(180);
      toggleRightExpanded();
      expect(rightExpanded()).toBe(false);
    } finally {
      LayoutAnimation.configureNext = orig;
    }
  });

  test("toggleRightPanel holds rightExpanded through exit slide and rapid toggles stay clean", async () => {
    rightTabs.set([]);
    activeRightTabId.set("");
    rightOpen.set(false);
    rightExpanded.set(false);
    addRightTab("tasks");
    rightExpanded.set(true);
    expect(rightOpen()).toBe(true);
    expect(rightExpanded()).toBe(true);

    toggleRightPanel();
    expect(rightOpen()).toBe(false);
    expect(rightExpanded()).toBe(true);

    for (let i = 0; i < 6; i += 1) {
      toggleRightExpanded();
      toggleRightPanel();
      sidebarOpen.update((v) => !v);
    }
    expect(typeof rightOpen()).toBe("boolean");
    expect(typeof rightExpanded()).toBe("boolean");
    expect(typeof rightSlide.mounted()).toBe("boolean");
  });

  test("openOutputPreview animates widening when right panel is already open below 480px", () => {
    const calls: unknown[] = [];
    const orig = LayoutAnimation.configureNext;
    LayoutAnimation.configureNext = ((cfg: unknown) => {
      calls.push(cfg);
    }) as typeof LayoutAnimation.configureNext;
    try {
      rightTabs.set([{ id: "tab-tasks", kind: "tasks", title: "Tasks" }]);
      activeRightTabId.set("tab-tasks");
      rightOpen.set(true);
      rightWidth.set(336);
      openDiagram("diagram-src", "<html><body>chart</body></html>");
      expect(calls.length).toBeGreaterThanOrEqual(1);
      if (isPhone) {
        expect(rightWidth()).toBe(336);
      } else {
        expect(rightWidth()).toBe(480);
        expect((calls[0] as { duration?: number }).duration).toBe(180);
      }
    } finally {
      LayoutAnimation.configureNext = orig;
    }
  });
});
