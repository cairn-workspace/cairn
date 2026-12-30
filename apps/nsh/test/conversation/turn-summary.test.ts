import { expect, test } from "nsh/test";
import { resolveRunningArrival } from "../../src/lib/running-arrival";
import {
  classifyChangedFile,
  extractChangedFiles,
  extractTurnOutputs,
  type TurnSummaryStepInput,
} from "../../src/lib/turn-summary";

const makeStep = (overrides: Partial<TurnSummaryStepInput>): TurnSummaryStepInput => ({
  key: overrides.key ?? "s1",
  kind: overrides.kind ?? "tool",
  title: overrides.title ?? "Edit",
  detail: overrides.detail ?? "",
  ...overrides,
});

test("classifyChangedFile maps core, tests, docs, and other files consistently", () => {
  expect(classifyChangedFile("apps/nsh/src/features/conversation/WorkTrace.tsx")).toBe("core");
  expect(classifyChangedFile("apps/nsh/test/html-preview-zoom.test.ts")).toBe("tests");
  expect(classifyChangedFile("docs/ui/preview-gestures.md")).toBe("docs");
  expect(classifyChangedFile("assets/demo.mp4")).toBe("other");
});

test("extractChangedFiles aggregates repeated edits, counts diff lines, and sorts by category", () => {
  const files = extractChangedFiles([
    makeStep({
      key: "d1",
      tool: "edit",
      command: "docs/ui/preview-gestures.md",
      input: "docs/ui/preview-gestures.md\n- old note\n+ new note",
    }),
    makeStep({
      key: "t1",
      tool: "write",
      command: "apps/nsh/test/zoom.test.ts",
      input: "apps/nsh/test/zoom.test.ts\nline 1\nline 2",
    }),
    makeStep({
      key: "c1",
      tool: "edit",
      command: "apps/nsh/src/lib/preview.ts",
      input: "apps/nsh/src/lib/preview.ts\n- old()\n+ newA()\n+ newB()",
    }),
    makeStep({
      key: "c2",
      tool: "edit",
      command: "apps/nsh/src/lib/preview.ts",
      input: "apps/nsh/src/lib/preview.ts\n+ newC()",
    }),
    makeStep({
      key: "r1",
      tool: "read",
      command: "apps/nsh/src/lib/ignored.ts",
      input: "apps/nsh/src/lib/ignored.ts",
    }),
  ]);

  expect(files.map((f) => f.category)).toEqual(["core", "tests", "docs"]);
  expect(files[0]?.name).toBe("preview.ts");
  expect(files[0]?.additions).toBe(3);
  expect(files[0]?.deletions).toBe(1);
  expect(files[0]?.diffLines.length).toBe(4);
  expect(files[1]?.additions).toBe(2);
  expect(files[1]?.deletions).toBe(0);
});

test("extractTurnOutputs classifies attachFile tool records", () => {
  const outputs = extractTurnOutputs([
    makeStep({
      key: "a1",
      tool: "attachFile",
      input: "file_path: outputs/demo.mp4",
      detail: "1080p recording",
    }),
    makeStep({
      key: "a2",
      tool: "attachFile",
      command: "outputs/audit.md",
      detail: "Regression notes",
    }),
    makeStep({
      key: "a3",
      tool: "attachFile",
      command: "outputs/report.html",
    }),
    makeStep({
      key: "a4",
      tool: "attachFile",
      command: "outputs/bundle.zip",
    }),
    makeStep({ key: "r1", tool: "read", command: "README.md" }),
  ]);

  expect(outputs.map((o) => ({ title: o.title, kind: o.kind, subtitle: o.subtitle }))).toEqual([
    { title: "demo.mp4", kind: "video", subtitle: "1080p recording" },
    { title: "audit.md", kind: "markdown", subtitle: "Regression notes" },
    { title: "report.html", kind: "html", subtitle: "outputs" },
    { title: "bundle.zip", kind: "file", subtitle: "outputs" },
  ]);
});

test("resolveRunningArrival steers before prose, interrupts mid-prose, and honors explicit queue", () => {
  expect(resolveRunningArrival({ streamingProse: false })).toBe("steer");
  expect(resolveRunningArrival({ streamingProse: true })).toBe("interrupt");
  expect(resolveRunningArrival({ streamingProse: false, explicitMode: "queue" })).toBe("queue");
  expect(resolveRunningArrival({ streamingProse: true, explicitMode: "queue" })).toBe("queue");
  expect(resolveRunningArrival({ streamingProse: true, explicitMode: "steer" })).toBe("steer");
});
