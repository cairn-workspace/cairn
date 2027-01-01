import { expect, test } from "nsh/test";
import * as disclosure from "../../src/lib/work-trace-disclosure";

test("multiple expanded rows keep peeking active until all rows close and settle promotes userExpanded", () => {
  const api = disclosure as Record<string, unknown>;
  expect(typeof api.setWorkTraceRowOpen).toBe("function");
  expect(typeof api.settleWorkTrace).toBe("function");
  const setRowOpen = api.setWorkTraceRowOpen as (
    ui: disclosure.WorkTraceDisclosureUiState,
    rowKey: string,
    open: boolean,
  ) => disclosure.WorkTraceDisclosureUiState;
  const settle = api.settleWorkTrace as (
    ui: disclosure.WorkTraceDisclosureUiState,
  ) => disclosure.WorkTraceDisclosureUiState;

  let ui = { ...disclosure.INITIAL_WORK_TRACE_UI_STATE };
  ui = setRowOpen(ui, "step-a", true);
  ui = setRowOpen(ui, "step-b", true);
  ui = setRowOpen(ui, "step-a", false);
  expect(ui.peeking).toBe(true);

  const settledInputs: disclosure.WorkTraceDisclosureInputs = {
    state: undefined,
    hasHeader: false,
    hasLabel: false,
    stepCount: 4,
    didWork: true,
    singleQuietStep: false,
    everActive: true,
  };
  ui = settle(ui);
  expect(disclosure.deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(true);

  ui = setRowOpen(ui, "step-b", false);
  expect(ui.peeking).toBe(false);
  expect(disclosure.deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(true);

  ui = disclosure.toggleWorkTraceTurn(true);
  expect(disclosure.deriveWorkTraceDisclosure(settledInputs, ui).open).toBe(false);
});

test("shouldAnimateWorkTraceSettle animates single-section multi-step collapse and skips pinned or reading traces", () => {
  const api = disclosure as Record<string, unknown>;
  expect(typeof api.shouldAnimateWorkTraceSettle).toBe("function");
  const shouldAnimate = api.shouldAnimateWorkTraceSettle as (
    inputs: disclosure.WorkTraceDisclosureInputs,
    ui: disclosure.WorkTraceDisclosureUiState,
  ) => boolean;

  const multiStepSettled: disclosure.WorkTraceDisclosureInputs = {
    state: undefined,
    hasHeader: false,
    hasLabel: false,
    stepCount: 4,
    didWork: true,
    singleQuietStep: false,
    everActive: true,
  };
  expect(shouldAnimate(multiStepSettled, disclosure.INITIAL_WORK_TRACE_UI_STATE)).toBe(true);
  expect(
    shouldAnimate(multiStepSettled, { ...disclosure.INITIAL_WORK_TRACE_UI_STATE, peeking: true }),
  ).toBe(false);
  expect(
    shouldAnimate(multiStepSettled, { ...disclosure.INITIAL_WORK_TRACE_UI_STATE, userExpanded: true }),
  ).toBe(false);
  expect(
    shouldAnimate({ ...multiStepSettled, singleQuietStep: true, stepCount: 1 }, disclosure.INITIAL_WORK_TRACE_UI_STATE),
  ).toBe(false);
  expect(
    shouldAnimate({ ...multiStepSettled, state: "stopped" }, disclosure.INITIAL_WORK_TRACE_UI_STATE),
  ).toBe(false);
});

test("session state persists open rows and wasActive across Coordinator trailing-to-before remounts", () => {
  const api = disclosure as Record<string, unknown>;
  expect(typeof api.readWorkTraceSessionState).toBe("function");
  expect(typeof api.writeWorkTraceSessionState).toBe("function");
  expect(typeof api.clearWorkTraceSessionStates).toBe("function");
  expect(typeof api.isWorkTraceRowOpen).toBe("function");

  const read = api.readWorkTraceSessionState as (key?: string) =>
    | { ui: disclosure.WorkTraceDisclosureUiState; everActive: boolean; wasActive: boolean }
    | undefined;
  const write = api.writeWorkTraceSessionState as (
    key: string | undefined,
    state: { ui: disclosure.WorkTraceDisclosureUiState; everActive: boolean; wasActive: boolean },
  ) => void;
  const clear = api.clearWorkTraceSessionStates as () => void;
  const isRowOpen = api.isWorkTraceRowOpen as (
    ui: disclosure.WorkTraceDisclosureUiState,
    rowKey: string,
  ) => boolean;
  const setRowOpen = api.setWorkTraceRowOpen as (
    ui: disclosure.WorkTraceDisclosureUiState,
    rowKey: string,
    open: boolean,
  ) => disclosure.WorkTraceDisclosureUiState;

  clear();
  const ui = setRowOpen(disclosure.INITIAL_WORK_TRACE_UI_STATE, "tool-42", true);
  write("coord-work-1", { ui, everActive: true, wasActive: true });

  const restored = read("coord-work-1");
  expect(restored?.everActive).toBe(true);
  expect(restored?.wasActive).toBe(true);
  expect(isRowOpen(restored!.ui, "tool-42")).toBe(true);
  expect(isRowOpen(restored!.ui, "other")).toBe(false);
  clear();
});
