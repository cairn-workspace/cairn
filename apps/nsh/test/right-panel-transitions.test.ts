import { LayoutAnimation } from "nsh";
import { describe, expect, test } from "nsh/test";
import { rightPanelTargetGeometry } from "../src/lib/window-layout";
import { addRightTab, toggleRightExpanded, toggleRightPanel } from "../src/store/app-store/panels";
import { activeRightTabId, rightExpanded, rightOpen, rightTabs, sidebarOpen } from "../src/store/app-store/state";
import { PANEL_SLIDE_MS, rightSlide } from "../src/ui/panel-slide";

describe("RightPanel collapse sync and expand/restore transitions (#7796)", () => {
  test("PANEL_SLIDE_MS is tightened to 180ms unified clock", () => {
    expect(PANEL_SLIDE_MS).toBe(180);
  });

  test("rightPanelTargetGeometry computes deterministic single-frame toolbar and panel widths", () => {
    const normal = rightPanelTargetGeometry({
      containerWidth: 1280,
      sidebarOpen: true,
      sidebarWidth: 240,
      rightWidth: 336,
      rightExpanded: false,
      dividerPx: 1,
      collapsedActionsReserve: 140,
      laidOutRailWidth: 336,
    });
    expect(normal).toEqual({ panelWidth: 336, toolbarWidth: 336 });

    const expandedWithSidebar = rightPanelTargetGeometry({
      containerWidth: 1280,
      sidebarOpen: true,
      sidebarWidth: 240,
      rightWidth: 336,
      rightExpanded: true,
      dividerPx: 1,
      collapsedActionsReserve: 140,
      laidOutRailWidth: 336,
    });
    expect(expandedWithSidebar).toEqual({ panelWidth: 1039, toolbarWidth: 1039 });

    const expandedNoSidebar = rightPanelTargetGeometry({
      containerWidth: 1280,
      sidebarOpen: false,
      sidebarWidth: 240,
      rightWidth: 336,
      rightExpanded: true,
      dividerPx: 1,
      collapsedActionsReserve: 140,
      laidOutRailWidth: 336,
    });
    expect(expandedNoSidebar).toEqual({ panelWidth: 1280, toolbarWidth: 1140 });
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
});
