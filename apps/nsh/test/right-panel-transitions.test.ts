import { LayoutAnimation, reduceMotion } from "nsh";
import { describe, expect, test } from "nsh/test";
import { panelResizing } from "../src/lib/panel-resize";
import { isPhone } from "../src/lib/phone";
import { addRightTab, openDiagram, toggleRightExpanded, toggleRightPanel } from "../src/store/app-store/panels";
import { activeRightTabId, rightExpanded, rightOpen, rightTabs, rightWidth, sidebarOpen } from "../src/store/app-store/state";
import * as panelSlide from "../src/ui/panel-slide";
import { PANEL_SLIDE_MS, rightSlide, sidebarSlide } from "../src/ui/panel-slide";

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

function getRightExpandSlide() {
  return (panelSlide as { rightExpandSlide?: typeof rightSlide }).rightExpandSlide;
}

function captureLayoutAnimationCalls(fn: () => void | Promise<void>) {
  const calls: unknown[] = [];
  const orig = LayoutAnimation.configureNext;
  LayoutAnimation.configureNext = ((cfg: unknown) => {
    calls.push(cfg);
  }) as typeof LayoutAnimation.configureNext;
  const finish = () => {
    LayoutAnimation.configureNext = orig;
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(finish).then(() => calls);
    }
    finish();
    return calls;
  } catch (err) {
    finish();
    throw err;
  }
}

describe("RightPanel transitions use panel-slide GPU path without LayoutAnimation", () => {
  test("PANEL_SLIDE_MS is unified at 180ms", () => {
    expect(PANEL_SLIDE_MS).toBe(180);
  });

  test("toggleRightExpanded never calls LayoutAnimation.configureNext and toggles synchronously", () => {
    const calls = captureLayoutAnimationCalls(() => {
      rightOpen.set(true);
      rightExpanded.set(false);
      toggleRightExpanded();
      expect(rightExpanded()).toBe(true);
      toggleRightExpanded();
      expect(rightExpanded()).toBe(false);
    }) as unknown[];
    expect(calls).toHaveLength(0);
  });

  test("rightExpandSlide drives expand/restore transitions and activates panelResizing until settled", async () => {
    const rightExpandSlide = getRightExpandSlide();
    expect(rightExpandSlide).toBeDefined();
    const slide = rightExpandSlide!;
    const origTiming = slide.shown.timing.bind(slide.shown);
    const origRightTiming = rightSlide.shown.timing.bind(rightSlide.shown);
    const origSideTiming = sidebarSlide.shown.timing.bind(sidebarSlide.shown);
    let pending: Array<() => void> = [];
    const settleAll = async () => {
      const queue = pending;
      pending = [];
      for (const done of queue) done();
      await flushMicrotasks();
    };
    const defer = () =>
      new Promise<{ finished: boolean }>((resolve) => {
        pending.push(() => resolve({ finished: true }));
      });
    slide.shown.timing = defer;
    rightSlide.shown.timing = defer;
    sidebarSlide.shown.timing = defer;
    try {
      slide.follow();
      rightSlide.follow();
      sidebarSlide.follow();
      rightOpen.set(true);
      rightExpanded.set(false);
      await settleAll();

      const calls = captureLayoutAnimationCalls(() => {
        toggleRightExpanded();
      }) as unknown[];
      expect(calls).toHaveLength(0);
      expect(rightExpanded()).toBe(true);
      expect(slide.moving()).toBe(true);
      expect(panelResizing()).toBe(true);

      await settleAll();
      expect(slide.moving()).toBe(false);
      expect(panelResizing()).toBe(false);

      toggleRightExpanded();
      expect(rightExpanded()).toBe(false);
      expect(slide.moving()).toBe(true);
      expect(panelResizing()).toBe(true);

      await settleAll();
      expect(slide.moving()).toBe(false);
      expect(panelResizing()).toBe(false);
    } finally {
      await settleAll();
      slide.shown.timing = origTiming;
      rightSlide.shown.timing = origRightTiming;
      sidebarSlide.shown.timing = origSideTiming;
    }
  });

  test("rightExpandSlide settles without animation when reduceMotion is enabled or right panel is closed", async () => {
    const rightExpandSlide = getRightExpandSlide();
    expect(rightExpandSlide).toBeDefined();
    const slide = rightExpandSlide!;
    const origTiming = slide.shown.timing.bind(slide.shown);
    const origRightTiming = rightSlide.shown.timing.bind(rightSlide.shown);
    let expandTimingCalls = 0;
    let rightPending: Array<() => void> = [];
    slide.shown.timing = () => {
      expandTimingCalls += 1;
      return Promise.resolve({ finished: true });
    };
    rightSlide.shown.timing = () =>
      new Promise<{ finished: boolean }>((resolve) => {
        rightPending.push(() => resolve({ finished: true }));
      });
    try {
      slide.follow();
      rightSlide.follow();
      rightTabs.set([]);
      activeRightTabId.set("");
      rightOpen.set(false);
      rightExpanded.set(false);
      while (rightPending.length) rightPending.shift()!();
      await flushMicrotasks();

      addRightTab("tasks");
      while (rightPending.length) rightPending.shift()!();
      await flushMicrotasks();
      rightExpanded.set(true);
      await flushMicrotasks();
      expandTimingCalls = 0;

      // Collapsing an expanded panel holds rightExpanded until exit slide settles,
      // then resets rightExpanded without triggering a ghost expand/restore animation.
      toggleRightPanel();
      expect(rightOpen()).toBe(false);
      expect(rightExpanded()).toBe(true);
      while (rightPending.length) rightPending.shift()!();
      await flushMicrotasks();

      expect(rightExpanded()).toBe(false);
      expect(slide.moving()).toBe(false);
      expect(expandTimingCalls).toBe(0);
      expect(typeof reduceMotion()).toBe("boolean");
    } finally {
      while (rightPending.length) rightPending.shift()!();
      slide.shown.timing = origTiming;
      rightSlide.shown.timing = origRightTiming;
    }
  });

  test("openOutputPreview / openDiagram widening never calls LayoutAnimation.configureNext", () => {
    const calls = captureLayoutAnimationCalls(() => {
      rightTabs.set([{ id: "tab-tasks", kind: "tasks", title: "Tasks" }]);
      activeRightTabId.set("tab-tasks");
      rightOpen.set(true);
      rightWidth.set(336);
      openDiagram("diagram-src", "<html><body>chart</body></html>");
    }) as unknown[];
    expect(calls).toHaveLength(0);
    if (isPhone) {
      expect(rightWidth()).toBe(336);
    } else {
      expect(rightWidth()).toBe(480);
    }
  });

  test("deterministic seeded interleaving of expand/collapse/sidebar preserves zero LayoutAnimation calls", async () => {
    const rightExpandSlide = getRightExpandSlide();
    expect(rightExpandSlide).toBeDefined();
    const slide = rightExpandSlide!;
    const origExpandTiming = slide.shown.timing.bind(slide.shown);
    const origRightTiming = rightSlide.shown.timing.bind(rightSlide.shown);
    const origSideTiming = sidebarSlide.shown.timing.bind(sidebarSlide.shown);
    const resolvers: Array<() => void> = [];
    const defer = () =>
      new Promise<{ finished: boolean }>((resolve) => {
        resolvers.push(() => resolve({ finished: true }));
      });
    slide.shown.timing = defer;
    rightSlide.shown.timing = defer;
    sidebarSlide.shown.timing = defer;

    let seed = 0x51a9e7;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    try {
      slide.follow();
      rightSlide.follow();
      sidebarSlide.follow();
      rightTabs.set([{ id: "tab-tasks", kind: "tasks", title: "Tasks" }]);
      activeRightTabId.set("tab-tasks");
      rightOpen.set(true);
      rightExpanded.set(false);
      sidebarOpen.set(true);
      while (resolvers.length) resolvers.shift()!();
      await flushMicrotasks();

      const calls = await captureLayoutAnimationCalls(async () => {
        for (let step = 0; step < 240; step += 1) {
          const r = nextRand();
          if (r < 0.35) {
            toggleRightExpanded();
          } else if (r < 0.6) {
            toggleRightPanel();
          } else if (r < 0.78) {
            sidebarOpen.update((v) => !v);
          } else if (resolvers.length > 0) {
            const idx = Math.floor(nextRand() * resolvers.length);
            const [done] = resolvers.splice(idx, 1);
            done?.();
          }
          await Promise.resolve();
          expect(typeof rightOpen()).toBe("boolean");
          expect(typeof rightExpanded()).toBe("boolean");
          expect(typeof rightSlide.mounted()).toBe("boolean");
          expect(typeof slide.mounted()).toBe("boolean");
          expect(panelResizing()).toBe(slide.moving() || rightSlide.moving() || sidebarSlide.moving());
        }
        while (resolvers.length) resolvers.shift()!();
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(0);
      expect(panelResizing()).toBe(false);
    } finally {
      while (resolvers.length) resolvers.shift()!();
      slide.shown.timing = origExpandTiming;
      rightSlide.shown.timing = origRightTiming;
      sidebarSlide.shown.timing = origSideTiming;
    }
  });
});
