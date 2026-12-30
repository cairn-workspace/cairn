import { expect, test } from "nsh/test";
import {
  formatTurnTitle,
  isSingleQuietStep,
  partitionSettledSteps,
  type MinimalWorkStep,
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
