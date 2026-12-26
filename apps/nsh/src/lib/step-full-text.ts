import { fetchOarRecord } from "../api/cairn-client";
import type { HostConfig, OarStreamRecord } from "../api/types";
import { applyFullToolRecords, type WorkStep } from "./work-trace";

export interface StepTruncationSummary {
  shownChars: number;
  originalChars: number;
}

const fullStepCache = new Map<string, WorkStep>();
const inflightFullSteps = new Map<string, Promise<WorkStep>>();

function cacheKeyOf(step: WorkStep): string | null {
  const refs = step.truncatedRecords;
  if (!refs || refs.length === 0) return null;
  return `${step.key}|${refs.map((r) => `${r.sessionId}:${r.globalSeq}`).join(",")}`;
}

function stripTrailingEllipsis(text: string): string {
  return text.endsWith("…") ? text.slice(0, -1) : text;
}

export function stepInputText(step: WorkStep): string {
  const shell = step.tool === "run" || step.title === "Run Command";
  return (shell ? step.command : step.input || step.command) ?? "";
}

export function stepTruncationSummary(
  step: WorkStep,
  displayedInput: string,
  displayedOutput: string,
): StepTruncationSummary | null {
  const refs = step.truncatedRecords;
  if (!refs || refs.length === 0) return null;
  const originalChars = refs.reduce((sum, item) => sum + item.originalChars, 0);
  const hasInput = refs.some((item) => item.hasInput);
  const hasOutput = refs.some((item) => item.hasOutput);
  let rawShown = 0;
  if (hasInput || !hasOutput) rawShown += stripTrailingEllipsis(displayedInput).length;
  if (hasOutput || !hasInput) rawShown += stripTrailingEllipsis(displayedOutput).length;
  const shownChars = originalChars > 0 ? Math.min(rawShown, originalChars) : rawShown;
  return { shownChars, originalChars };
}

export function cachedFullStep(step: WorkStep): WorkStep | null {
  const key = cacheKeyOf(step);
  if (!key) return null;
  return fullStepCache.get(key) ?? null;
}

export function clearFullStepCache(): void {
  fullStepCache.clear();
  inflightFullSteps.clear();
}

export async function loadFullStepRecords(
  host: HostConfig,
  step: WorkStep,
): Promise<WorkStep> {
  const refs = step.truncatedRecords;
  const key = cacheKeyOf(step);
  if (!refs || refs.length === 0 || !key) return step;
  const cached = fullStepCache.get(key);
  if (cached) return cached;
  const existing = inflightFullSteps.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const fetched = await Promise.all(
      refs.map((ref) => fetchOarRecord(host, ref.sessionId, ref.globalSeq)),
    );
    const records = fetched.filter((rec): rec is OarStreamRecord => rec !== null);
    if (records.length === 0) {
      throw new Error("Full step record unavailable");
    }
    const resolved = applyFullToolRecords(step, records);
    fullStepCache.set(key, resolved);
    return resolved;
  })().finally(() => {
    inflightFullSteps.delete(key);
  });
  inflightFullSteps.set(key, promise);
  return promise;
}
