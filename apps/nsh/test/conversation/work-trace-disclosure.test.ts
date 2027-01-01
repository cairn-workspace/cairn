import { expect, test } from "nsh/test";
import { stepLine } from "../../src/lib/trace-text";
import {
  deriveWorkTraceDisclosure,
  formatTurnTitle,
  INITIAL_WORK_TRACE_UI_STATE,
  isSingleQuietStep,
  partitionSettledSteps,
  reactivateWorkTrace,
  settleWorkTrace,
  setWorkTracePeeking,
  toggleWorkTraceTurn,
  type MinimalWorkStep,
  type WorkTraceDisclosureInputs,
} from "../../src/lib/work-trace-disclosure";

const hasMutatingMark = (step: MinimalWorkStep) =>
  step.tool === "edit" || step.tool === "write" || step.tool === "dispatchTask" || step.tool === "archiveTasks";

test("partitionSettledSteps groups consecutive read-only exploration and keeps milestones flat", () => {
  const steps: MinimalWorkStep[] = [
    { key: "t1", kind: "thinking" },
    { key: "r1", kind: "tool", tool: "read" },
    { key: "r2", kind: "tool", tool: "read" },
    { key: "r3", kind: "tool", tool: "search" },
    { key: "e1", kind: "tool", tool: "edit" },
    { key: "r4", kind: "tool", tool: "read" },
    { key: "b1", kind: "tool", tool: "run" },
  ];

  const partitioned = partitionSettledSteps(steps, hasMutatingMark);
  expect(
    partitioned.map((entry) =>
      entry.kind === "group" ? `group:${entry.steps.length}` : `single:${entry.key}`,
    ),
  ).toEqual(["single:t1", "group:3", "single:e1", "single:r4", "single:b1"]);
});

test("isSingleQuietStep omits Worked-for wrapper only for a single settled quiet step", () => {
  const step: MinimalWorkStep = { key: "s1", kind: "tool", tool: "inspectTask" };
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [step],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(true);
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [step, { key: "s2", kind: "tool", tool: "listTasks" }],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
  expect(
    isSingleQuietStep({
      settled: false,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [step],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: true,
      firstSectionSteps: [step],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [{ key: "s-run", kind: "tool", tool: "run" }],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [{ key: "s-dispatch", kind: "tool", tool: "dispatchTask" }],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
  expect(
    isSingleQuietStep({
      settled: true,
      hasHeader: false,
      hasLabel: false,
      sectionCount: 1,
      firstSectionHasNote: false,
      firstSectionSteps: [{ key: "s-git", kind: "tool" }],
      isRemembered: () => false,
      hasMark: hasMutatingMark,
    }),
  ).toBe(false);
});

const zhLabels = {
  interruptedTrace: "已暂停的排查过程",
  workFailed: "处理失败",
  worked: "已处理",
  workedFor: (time: string) => `用时 ${time}`,
  minutes: (min: number, sec: number) => [min ? `${min} 分` : "", sec ? `${sec} 秒` : ""].filter(Boolean).join(" "),
};
const enLabels = {
  interruptedTrace: "Paused trace",
  workFailed: "Work failed",
  worked: "Worked",
  workedFor: (time: string) => `Worked for ${time}`,
  minutes: (min: number, sec: number) => [min ? `${min}m` : "", sec ? `${sec}s` : ""].filter(Boolean).join(" "),
};

test("formatTurnTitle suppresses duration wording on paused/stopped turns", () => {
  expect(formatTurnTitle(false, 46_000, zhLabels, true)).toBe("已暂停的排查过程");
  expect(formatTurnTitle(false, 46_000, enLabels, true)).toBe("Paused trace");
  expect(/用时\s+46\s+秒/.test(formatTurnTitle(false, 46_000, zhLabels, false))).toBe(true);
  expect(formatTurnTitle(false, 46_000, enLabels, false)).toBe("Worked for 46s");
  expect(formatTurnTitle(true, 46_000, zhLabels, false)).toBe("处理失败");
});

test("stepLine renders settled thinking duration instead of forcing underway shimmer text", () => {
  const underwayThought = {
    key: "t1",
    kind: "thinking" as const,
    title: "Thinking",
    detail: "Checking files",
    icon: "sparkles" as const,
    durationMs: 3_000,
    underway: true,
  };
  const settledThought = { ...underwayThought, underway: false };
  expect(stepLine(underwayThought, "zh")).toBe("思考中");
  expect(stepLine(underwayThought, "en")).toBe("Thinking");
  expect(stepLine(settledThought, "zh")).toBe("思考了 3\u00a0秒");
  expect(stepLine(settledThought, "en")).toBe("Thought for 3s");
});

test("WorkTraceDisclosure enables smooth reveal on live settle while keeping historical mount quiet", () => {
  const historyView = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: false,
    },
    INITIAL_WORK_TRACE_UI_STATE,
  );
  expect(historyView.open).toBe(false);
  expect(historyView.reveal).toBe(false);
  expect(historyView.fadeTrigger).toBe(false);

  const liveSettledView = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    INITIAL_WORK_TRACE_UI_STATE,
  );
  expect(liveSettledView.open).toBe(false);
  expect(liveSettledView.reveal).toBe(true);
  expect(liveSettledView.fadeTrigger).toBe(true);
});

test("WorkTraceDisclosure state machine preserves all Layer 1 TLA+ invariants across seeded interleavings", () => {
  let seed = 0x8642_2026;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  for (let trial = 0; trial < 200; trial += 1) {
    const startHistorical = trial % 4 === 0;
    let phase: "active" | "settled" | "stopped" | "failed" = startHistorical ? "settled" : "active";
    let shape: "empty" | "thinking" | "burst" | "multi_section" = startHistorical ? "burst" : "empty";
    let everActive = !startHistorical;
    let ui = { ...INITIAL_WORK_TRACE_UI_STATE };

    const toInputs = (): WorkTraceDisclosureInputs => ({
      state: phase === "settled" ? undefined : phase,
      hasHeader: false,
      hasLabel: false,
      stepCount: shape === "empty" ? 0 : shape === "thinking" ? 1 : 4,
      didWork: shape === "burst" || shape === "multi_section",
      singleQuietStep: phase === "settled" && shape === "thinking",
      everActive,
    });

    for (let step = 0; step < 18; step += 1) {
      const action = nextRand() % 8;
      const beforeView = deriveWorkTraceDisclosure(toInputs(), ui);

      if (action <= 2 && phase === "active") {
        shape = action === 0 ? "thinking" : action === 1 ? "burst" : "multi_section";
      } else if (action === 3 && phase === "active" && shape !== "empty") {
        const key = nextRand() % 2 === 0 ? "group:g1" : "group:g2/step:s1";
        const nextOpen = !(ui.peekingKeys ?? []).includes(key);
        ui = setWorkTracePeeking(ui, nextOpen, key);
      } else if (action === 4 && phase === "active" && shape !== "empty") {
        const wasPeeking = ui.peeking;
        const wasUserExpanded = ui.userExpanded;
        phase = "settled";
        if (shape !== "thinking") {
          ui = settleWorkTrace(ui);
        }
        const afterView = deriveWorkTraceDisclosure(toInputs(), ui);
        const autoCollapse = !afterView.hideTrigger && !wasPeeking && !wasUserExpanded;
        // Invariant 1 (NoDoubleSnapOnSettle): auto-collapse closes atomically on frame 0
        if (autoCollapse) {
          expect(afterView.open).toBe(false);
          // Invariant 2 (SmoothRevealOnLiveSettle): live auto-collapse uses smooth reveal animation
          expect(afterView.reveal).toBe(true);
        }
        // Invariant 3 (PeekingPreservedOnSettle): peeking stays open across settle
        if (wasPeeking) {
          expect(afterView.open).toBe(true);
        }
        // Invariant 3b (UserExpandedPreservedOnSettle): user-expanded turn stays open across settle
        if (wasUserExpanded) {
          expect(afterView.open).toBe(true);
        }
        // Invariant 4 (UnifiedTreePreservesThought): lone thought remains pinned without trigger teardown
        if (shape === "thinking") {
          expect(afterView.pinned).toBe(true);
          expect(afterView.hideTrigger).toBe(true);
          expect(afterView.open).toBe(true);
        }
      } else if (action === 5 && (phase === "settled" || phase === "failed") && !beforeView.hideTrigger) {
        ui = toggleWorkTraceTurn(beforeView.open);
        const afterView = deriveWorkTraceDisclosure(toInputs(), ui);
        expect(afterView.open).toBe(!beforeView.open);
        expect(afterView.reveal).toBe(true);
      } else if (action === 6 && phase === "settled") {
        const wasUserExpanded = ui.userExpanded;
        phase = "active";
        everActive = true;
        ui = reactivateWorkTrace(ui);
        const afterView = deriveWorkTraceDisclosure(toInputs(), ui);
        expect(afterView.open).toBe(true);
        expect(afterView.hideTrigger).toBe(true);
        if (wasUserExpanded) {
          expect(ui.userExpanded).toBe(true);
          expect(afterView.flat).toBe(true);
        }
      } else if (action === 7 && phase === "active") {
        phase = nextRand() % 2 === 0 ? "stopped" : "failed";
      }

      const view = deriveWorkTraceDisclosure(toInputs(), ui);
      if (phase === "active" || phase === "stopped") {
        expect(view.open).toBe(true);
        expect(view.hideTrigger).toBe(true);
      }
      if (phase === "settled" && !everActive && !ui.userToggled) {
        expect(view.reveal).toBe(false);
      }
      if (phase === "settled" && (ui.peeking || ui.userExpanded)) {
        expect(view.open).toBe(true);
      }
      expect(view.fadeTrigger).toBe(!view.pinned && everActive && !ui.userToggled);
    }
  }
});

test("setWorkTracePeeking tracks multiple keys and cascades parent group close without dropping siblings", () => {
  let ui = { ...INITIAL_WORK_TRACE_UI_STATE };
  ui = setWorkTracePeeking(ui, true, "group:a");
  ui = setWorkTracePeeking(ui, true, "group:b");
  ui = setWorkTracePeeking(ui, true, "group:b/step:b1");
  expect(ui.peeking).toBe(true);

  ui = setWorkTracePeeking(ui, false, "group:a");
  expect(ui.peeking).toBe(true);
  expect(
    deriveWorkTraceDisclosure(
      {
        state: undefined,
        hasHeader: false,
        hasLabel: false,
        stepCount: 4,
        didWork: true,
        singleQuietStep: false,
        everActive: true,
      },
      ui,
    ).open,
  ).toBe(true);

  ui = setWorkTracePeeking(ui, false, "group:b");
  expect(ui.peeking).toBe(false);
  expect(ui.peekingKeys).toEqual([]);
  const settled = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    ui,
  );
  expect(settled.open).toBe(false);
  expect(settled.reveal).toBe(true);
});

test("settleWorkTrace promotes peeking to userExpanded without flipping userToggled", () => {
  const settledInputs: WorkTraceDisclosureInputs = {
    state: undefined,
    hasHeader: false,
    hasLabel: false,
    stepCount: 4,
    didWork: true,
    singleQuietStep: false,
    everActive: true,
  };
  let ui = setWorkTracePeeking(INITIAL_WORK_TRACE_UI_STATE, true, "group:a/step:1");
  ui = settleWorkTrace(ui);
  expect(ui.userExpanded).toBe(true);
  expect(ui.userToggled).toBe(false);
  expect(deriveWorkTraceDisclosure(settledInputs, ui).fadeTrigger).toBe(true);

  ui = setWorkTracePeeking(ui, false, "group:a/step:1");
  expect(ui.peeking).toBe(false);
  expect(deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(true);
});

test("reactivateWorkTrace preserves userExpanded and flat layout across multi-burst settle", () => {
  const expanded = toggleWorkTraceTurn(false);
  expect(expanded.userExpanded).toBe(true);
  expect(expanded.flat).toBe(true);

  const reactivated = reactivateWorkTrace(expanded);
  expect(reactivated.userExpanded).toBe(true);
  expect(reactivated.flat).toBe(true);

  const liveView = deriveWorkTraceDisclosure(
    {
      state: "active",
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    reactivated,
  );
  expect(liveView.open).toBe(true);
  expect(liveView.flat).toBe(true);

  const settledView = deriveWorkTraceDisclosure(
    {
      state: undefined,
      hasHeader: false,
      hasLabel: false,
      stepCount: 4,
      didWork: true,
      singleQuietStep: false,
      everActive: true,
    },
    reactivated,
  );
  expect(settledView.open).toBe(true);
  expect(settledView.flat).toBe(true);
  expect(settledView.fadeTrigger).toBe(false);
});
