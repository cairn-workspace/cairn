export interface TurnTitleLabels {
  interruptedTrace: string;
  workFailed: string;
  worked: string;
  workedFor: (time: string) => string;
  minutes: (min: number, sec: number) => string;
}

export interface MinimalWorkStep {
  key: string;
  kind: "thinking" | "tool" | "note" | "card";
  tool?: string;
}

export type StepPartition<T extends MinimalWorkStep = MinimalWorkStep> =
  | { kind: "single"; key: string; step: T }
  | { kind: "group"; key: string; steps: T[] };

export interface WorkTraceDisclosureUiState {
  userExpanded: boolean;
  flat: boolean;
  peeking: boolean;
  userToggled: boolean;
  openRowKeys?: readonly string[];
}

export interface WorkTraceDisclosureInputs {
  state?: "active" | "stopped" | "failed";
  hasHeader: boolean;
  hasLabel: boolean;
  stepCount: number;
  didWork: boolean;
  singleQuietStep: boolean;
  everActive?: boolean;
}

export interface WorkTraceDisclosureView {
  pinned: boolean;
  hideTrigger: boolean;
  open: boolean;
  reveal: boolean;
  fadeTrigger: boolean;
  flat: boolean;
}

export interface WorkTraceSessionState {
  ui: WorkTraceDisclosureUiState;
  everActive: boolean;
  wasActive: boolean;
}

export const INITIAL_WORK_TRACE_UI_STATE: WorkTraceDisclosureUiState = {
  userExpanded: false,
  flat: false,
  peeking: false,
  userToggled: false,
  openRowKeys: [],
};

const MAX_SESSION_STATES = 500;
const sessionStates = new Map<string, WorkTraceSessionState>();

export function readWorkTraceSessionState(traceKey?: string): WorkTraceSessionState | undefined {
  if (!traceKey) return undefined;
  return sessionStates.get(traceKey);
}

export function writeWorkTraceSessionState(
  traceKey: string | undefined,
  state: WorkTraceSessionState,
): void {
  if (!traceKey) return;
  if (sessionStates.has(traceKey)) sessionStates.delete(traceKey);
  sessionStates.set(traceKey, state);
  if (sessionStates.size > MAX_SESSION_STATES) {
    const oldest = sessionStates.keys().next().value;
    if (oldest !== undefined) sessionStates.delete(oldest);
  }
}

export function clearWorkTraceSessionStates(): void {
  sessionStates.clear();
}

export function isWorkTraceRowOpen(ui: WorkTraceDisclosureUiState, rowKey: string): boolean {
  return ui.openRowKeys?.includes(rowKey) ?? false;
}

export function deriveWorkTraceDisclosure(
  inputs: WorkTraceDisclosureInputs,
  ui: WorkTraceDisclosureUiState,
): WorkTraceDisclosureView {
  const active = inputs.state === "active";
  const stopped = inputs.state === "stopped";
  const everActive = Boolean(inputs.everActive || active);
  const pinned =
    active ||
    stopped ||
    inputs.singleQuietStep ||
    (inputs.state !== "failed" && inputs.stepCount > 0 && !inputs.didWork);
  const open = pinned || ui.peeking || ui.userExpanded;
  const reveal = !pinned && (ui.userToggled || everActive);
  const fadeTrigger = !pinned && everActive && !ui.userToggled;
  return {
    pinned,
    hideTrigger: pinned,
    open,
    reveal,
    fadeTrigger,
    flat: ui.flat && !active,
  };
}

export function shouldAnimateWorkTraceSettle(
  inputs: WorkTraceDisclosureInputs,
  ui: WorkTraceDisclosureUiState,
): boolean {
  const view = deriveWorkTraceDisclosure({ ...inputs, everActive: true }, ui);
  return !view.pinned && !view.open;
}

export function toggleWorkTraceTurn(currentlyOpen: boolean): WorkTraceDisclosureUiState {
  return {
    userExpanded: !currentlyOpen,
    flat: true,
    peeking: false,
    userToggled: true,
    openRowKeys: [],
  };
}

export function setWorkTracePeeking(
  ui: WorkTraceDisclosureUiState,
  open: boolean,
): WorkTraceDisclosureUiState {
  return { ...ui, peeking: open };
}

export function setWorkTraceRowOpen(
  ui: WorkTraceDisclosureUiState,
  rowKey: string,
  open: boolean,
): WorkTraceDisclosureUiState {
  const prev = ui.openRowKeys ?? [];
  const next = open
    ? prev.includes(rowKey)
      ? prev
      : [...prev, rowKey]
    : prev.filter((k) => k !== rowKey);
  return {
    ...ui,
    openRowKeys: next,
    peeking: next.length > 0,
  };
}

export function settleWorkTrace(ui: WorkTraceDisclosureUiState): WorkTraceDisclosureUiState {
  if (!ui.peeking && !(ui.openRowKeys && ui.openRowKeys.length > 0)) return ui;
  return {
    ...ui,
    userExpanded: true,
    userToggled: true,
  };
}

export function reactivateWorkTrace(ui: WorkTraceDisclosureUiState): WorkTraceDisclosureUiState {
  if (ui.userExpanded) return ui;
  return {
    ...ui,
    userExpanded: false,
    flat: false,
    userToggled: false,
  };
}

export function isGroupableExplorationStep<T extends MinimalWorkStep>(
  step: T,
  hasMark: (step: T) => boolean,
): boolean {
  return step.kind === "tool" && !hasMark(step) && step.tool !== "run";
}

export function partitionSettledSteps<T extends MinimalWorkStep>(
  steps: readonly T[],
  hasMark: (step: T) => boolean,
): StepPartition<T>[] {
  const out: StepPartition<T>[] = [];
  let buf: T[] = [];
  const flush = () => {
    if (buf.length >= 2) {
      out.push({ kind: "group", key: `grp-${buf[0]!.key}`, steps: buf });
    } else if (buf.length === 1) {
      out.push({ kind: "single", key: buf[0]!.key, step: buf[0]! });
    }
    buf = [];
  };
  for (const step of steps) {
    if (isGroupableExplorationStep(step, hasMark)) {
      buf.push(step);
    } else {
      flush();
      out.push({ kind: "single", key: step.key, step });
    }
  }
  flush();
  return out;
}

export function isSingleQuietStep<T extends MinimalWorkStep>(opts: {
  settled: boolean;
  hasHeader: boolean;
  hasLabel: boolean;
  sectionCount: number;
  firstSectionHasNote: boolean;
  firstSectionSteps: readonly T[];
  isRemembered: (step: T) => boolean;
  hasMark: (step: T) => boolean;
}): boolean {
  if (
    !opts.settled ||
    opts.hasHeader ||
    opts.hasLabel ||
    opts.sectionCount !== 1 ||
    opts.firstSectionHasNote ||
    opts.firstSectionSteps.length !== 1
  ) {
    return false;
  }
  const only = opts.firstSectionSteps[0]!;
  if (opts.isRemembered(only)) return false;
  return (
    only.kind === "thinking" ||
    (only.kind === "tool" && Boolean(only.tool) && isGroupableExplorationStep(only, opts.hasMark))
  );
}

export function formatTurnTitle(
  failed: boolean,
  durationMs: number | undefined,
  text: TurnTitleLabels,
  stopped = false,
): string {
  if (stopped) return text.interruptedTrace;
  if (failed) return text.workFailed;
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return text.worked;
  const sec = Math.max(1, Math.round(durationMs / 1000));
  return text.workedFor(text.minutes(Math.floor(sec / 60), sec % 60));
}
