import { BACKEND_RUNTIME_IDS, type BackendRuntimeId } from './agent-backend.js';

export const ASK_PARK_MS = 70_000;

export const ASK_PARK_MARGIN_MS = 15_000;

export const ACP_TOOL_HANDOFF_MARGIN_MS = 10_000;

export const ASK_PARK_MIN_MS = 5_000;

export const OAR_ASK_PARK_MAX_MS = 45_000;

const ACP_TOOL_CALL_TIMEOUT_OVERRIDES: Readonly<Partial<Record<BackendRuntimeId, number | null>>> =
  {
    devin: 60_000,
    antigravity: 180_000,
  };

export const ACP_TOOL_CALL_TIMEOUT_MS: Record<BackendRuntimeId, number | null> = Object.freeze(
  Object.fromEntries(
    BACKEND_RUNTIME_IDS.map((id) => [id, ACP_TOOL_CALL_TIMEOUT_OVERRIDES[id] ?? null]),
  ) as Record<BackendRuntimeId, number | null>,
);

export function askParkMsForRuntime(runtimeId: BackendRuntimeId | null): number {
  const toolTimeout = runtimeId === null ? null : ACP_TOOL_CALL_TIMEOUT_MS[runtimeId];
  if (toolTimeout === null) return ASK_PARK_MS;
  return Math.max(ASK_PARK_MIN_MS, Math.min(ASK_PARK_MS, toolTimeout - ASK_PARK_MARGIN_MS));
}

export function oarQuestionParkMsForRuntime(runtimeId: string | null): number {
  const known =
    runtimeId !== null && Object.hasOwn(ACP_TOOL_CALL_TIMEOUT_MS, runtimeId)
      ? (runtimeId as BackendRuntimeId)
      : null;
  return Math.min(askParkMsForRuntime(known), OAR_ASK_PARK_MAX_MS);
}

export function acpToolCallBudgetMs(runtimeId: BackendRuntimeId | null): number | null {
  const toolTimeout = runtimeId === null ? null : ACP_TOOL_CALL_TIMEOUT_MS[runtimeId];
  if (toolTimeout === null) return null;
  return Math.max(1_000, toolTimeout - ACP_TOOL_HANDOFF_MARGIN_MS);
}
