import type {
  StepTokenUsage,
  TraceAccountSwitchInfo,
  TraceErrorInfo,
  TraceItem,
  TruncatedStepRecord,
  WorkStep,
} from "./work-trace-types";

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const entriesA = Object.entries(a);
  const entriesB = Object.entries(b);
  if (entriesA.length !== entriesB.length) return false;
  const mapB = new Map(entriesB);
  for (const [key, valA] of entriesA) {
    if (!mapB.has(key) || !deepEqual(valA, mapB.get(key))) return false;
  }
  return true;
}

function truncatedRecordsEqual(
  a: readonly TruncatedStepRecord[] | undefined,
  b: readonly TruncatedStepRecord[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      !x ||
      !y ||
      x.sessionId !== y.sessionId ||
      x.globalSeq !== y.globalSeq ||
      x.originalChars !== y.originalChars ||
      x.hasInput !== y.hasInput ||
      x.hasOutput !== y.hasOutput
    ) {
      return false;
    }
  }
  return true;
}

function tokenUsageEqual(a: StepTokenUsage | undefined, b: StepTokenUsage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite &&
    a.total === b.total
  );
}

function errorInfoEqual(a: TraceErrorInfo | undefined, b: TraceErrorInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.failure === b.failure &&
    a.code === b.code &&
    a.resetsAt === b.resetsAt &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.rawMessage === b.rawMessage
  );
}

function accountSwitchEqual(
  a: TraceAccountSwitchInfo | undefined,
  b: TraceAccountSwitchInfo | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.vendor === b.vendor &&
    a.fromAccountId === b.fromAccountId &&
    a.toAccountId === b.toAccountId &&
    a.fromLabel === b.fromLabel &&
    a.toLabel === b.toLabel &&
    a.machineName === b.machineName &&
    a.automatic === b.automatic &&
    a.summary === b.summary &&
    a.limitedModel === b.limitedModel &&
    a.limitReason === b.limitReason
  );
}

export function workStepsEqual(a: WorkStep, b: WorkStep): boolean {
  if (a === b) return true;
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.cardMessageId === b.cardMessageId &&
    a.title === b.title &&
    a.tool === b.tool &&
    a.mcpServer === b.mcpServer &&
    a.fullToolName === b.fullToolName &&
    a.command === b.command &&
    a.description === b.description &&
    a.input === b.input &&
    a.copyInput === b.copyInput &&
    a.detail === b.detail &&
    a.status === b.status &&
    a.exitCode === b.exitCode &&
    a.cwd === b.cwd &&
    a.startedAt === b.startedAt &&
    a.durationMs === b.durationMs &&
    a.underway === b.underway &&
    a.icon === b.icon &&
    truncatedRecordsEqual(a.truncatedRecords, b.truncatedRecords)
  );
}

export function reconcileWorkSteps(prev: WorkStep[] | undefined, next: WorkStep[]): WorkStep[] {
  if (!prev || prev.length === 0) return next;
  const prevByKey = new Map<string, WorkStep>();
  for (const step of prev) prevByKey.set(step.key, step);
  let allSame = prev.length === next.length;
  const out = new Array<WorkStep>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const candidate = next[i];
    if (!candidate) continue;
    const existing = prevByKey.get(candidate.key);
    const resolved = existing && workStepsEqual(existing, candidate) ? existing : candidate;
    out[i] = resolved;
    if (allSame && resolved !== prev[i]) allSame = false;
  }
  return allSame ? prev : out;
}

export function traceItemsEqual(a: TraceItem, b: TraceItem): boolean {
  if (a === b) return true;
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.text === b.text &&
    a.briefing === b.briefing &&
    a.title === b.title &&
    a.durationMs === b.durationMs &&
    a.at === b.at &&
    a.state === b.state &&
    a.sender === b.sender &&
    a.systemKind === b.systemKind &&
    a.streaming === b.streaming &&
    a.steps === b.steps &&
    tokenUsageEqual(a.tokenUsage, b.tokenUsage) &&
    errorInfoEqual(a.errorInfo, b.errorInfo) &&
    accountSwitchEqual(a.accountSwitch, b.accountSwitch) &&
    deepEqual(a.approval, b.approval) &&
    deepEqual(a.compaction, b.compaction) &&
    deepEqual(a.questionAnswer, b.questionAnswer)
  );
}

export function reconcileTraceItems(prev: TraceItem[] | undefined, next: TraceItem[]): TraceItem[] {
  if (!prev || prev.length === 0) return next;
  const prevByKey = new Map<string, TraceItem>();
  for (const item of prev) prevByKey.set(item.key, item);
  let allSame = prev.length === next.length;
  const out = new Array<TraceItem>(next.length);
  for (let i = 0; i < next.length; i += 1) {
    const candidate = next[i];
    if (!candidate) continue;
    const existing = prevByKey.get(candidate.key);
    let resolved: TraceItem = candidate;
    if (existing) {
      if (existing.steps && candidate.steps) {
        const steps = reconcileWorkSteps(existing.steps, candidate.steps);
        if (steps !== candidate.steps) {
          resolved = { ...candidate, steps };
        }
      }
      if (traceItemsEqual(existing, resolved)) {
        resolved = existing;
      }
    }
    out[i] = resolved;
    if (allSame && resolved !== prev[i]) allSame = false;
  }
  return allSame ? prev : out;
}
