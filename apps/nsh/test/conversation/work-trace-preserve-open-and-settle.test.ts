import { expect, test } from "nsh/test";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";
import { interleaveCoordinatorWork, placeCoordinatorWork } from "../../src/lib/work-trace";
import {
  deriveWorkTraceDisclosure,
  INITIAL_WORK_TRACE_UI_STATE,
  settleWorkTrace,
  setWorkTracePeeking,
  shouldAnimateWorkTraceSettle,
  toggleWorkTraceTurn,
  type WorkTraceDisclosureInputs,
} from "../../src/lib/work-trace-disclosure";

test("multiple expanded rows keep peeking active until all rows close and settle promotes userExpanded", () => {
  let ui = { ...INITIAL_WORK_TRACE_UI_STATE };
  ui = setWorkTracePeeking(ui, true, "step-a");
  ui = setWorkTracePeeking(ui, true, "step-b");
  ui = setWorkTracePeeking(ui, false, "step-a");
  expect(ui.peeking).toBe(true);

  const settledInputs: WorkTraceDisclosureInputs = {
    state: undefined,
    hasHeader: false,
    hasLabel: false,
    stepCount: 4,
    didWork: true,
    singleQuietStep: false,
    everActive: true,
  };
  ui = settleWorkTrace(ui);
  expect(ui.userToggled).toBe(false);
  expect(deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(true);

  ui = setWorkTracePeeking(ui, false, "step-b");
  expect(ui.peeking).toBe(false);
  expect(deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(true);

  ui = toggleWorkTraceTurn(true);
  expect(deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(false);
});

test("shouldAnimateWorkTraceSettle animates single-section multi-step collapse and skips pinned or reading traces", () => {
  const multiStepSettled: WorkTraceDisclosureInputs = {
    state: undefined,
    hasHeader: false,
    hasLabel: false,
    stepCount: 4,
    didWork: true,
    singleQuietStep: false,
    everActive: true,
  };
  expect(shouldAnimateWorkTraceSettle(multiStepSettled, INITIAL_WORK_TRACE_UI_STATE)).toBe(true);
  expect(
    shouldAnimateWorkTraceSettle(multiStepSettled, { ...INITIAL_WORK_TRACE_UI_STATE, peeking: true }),
  ).toBe(false);
  expect(
    shouldAnimateWorkTraceSettle(multiStepSettled, { ...INITIAL_WORK_TRACE_UI_STATE, userExpanded: true }),
  ).toBe(false);
  expect(
    shouldAnimateWorkTraceSettle({ ...multiStepSettled, singleQuietStep: true, stepCount: 1 }, INITIAL_WORK_TRACE_UI_STATE),
  ).toBe(false);
  expect(
    shouldAnimateWorkTraceSettle({ ...multiStepSettled, state: "stopped" }, INITIAL_WORK_TRACE_UI_STATE),
  ).toBe(false);
});

test("interleaveCoordinatorWork preserves work row identity across trailing-to-before relocation without a session map", () => {
  const userMsg: CairnMessage = {
    id: "m-u1",
    role: "user",
    content: "check",
    createdAt: new Date(1000).toISOString(),
  };
  const replyMsg: CairnMessage = {
    id: "m-a1",
    role: "assistant",
    content: "done",
    createdAt: new Date(3000).toISOString(),
  };
  const baseRecords: OarStreamRecord[] = [
    { sessionId: "s1", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1000, kind: "user", payload: { text: "check" } },
    { sessionId: "s1", runEpoch: 1, oarSeq: 2, globalSeq: 2, at: 1100, kind: "thinking", payload: { text: "" } },
  ];
  const live = placeCoordinatorWork([userMsg], baseRecords, true);
  const liveKey = interleaveCoordinatorWork([userMsg], live.before, live.trailing).find((r) => r.kind === "work")?.key;

  const settledRecords: OarStreamRecord[] = [
    ...baseRecords,
    {
      sessionId: "s1",
      runEpoch: 1,
      oarSeq: 3,
      globalSeq: 3,
      at: 1400,
      kind: "tool",
      payload: { toolCallId: "t1", toolName: "read", arguments: { path: "README.md" }, status: "completed", output: "ok" },
    },
    { sessionId: "s1", runEpoch: 1, oarSeq: 4, globalSeq: 4, at: 3000, kind: "assistant", payload: { text: "done" } },
  ];
  const settled = placeCoordinatorWork([userMsg, replyMsg], settledRecords, false);
  const settledKey = interleaveCoordinatorWork([userMsg, replyMsg], settled.before, settled.trailing).find((r) => r.kind === "work")?.key;

  expect(liveKey).toBe("work:s1-1-2");
  expect(settledKey).toBe("work:s1-1-2");
});
