import { isTerminalTodoPhase as isSharedTerminalTodoPhase } from "../../../../packages/shared/src/protocol/phase";
import type { CairnMachine, CairnTodo, OarHandoffTarget } from "../api/types";
import { getLocale, t } from "../i18n";
import { joinWords } from "./task-standing";

export function isTerminalTodoPhase(phase?: string | null): boolean {
  const normalized = (phase ?? "").toLowerCase();
  return (
    isSharedTerminalTodoPhase(normalized) ||
    normalized.includes("done") ||
    normalized.includes("complete") ||
    normalized.includes("merged") ||
    normalized.includes("landed")
  );
}

export function findOfflineWorkerMachine(
  todo: CairnTodo | null,
  machines: readonly CairnMachine[],
): CairnMachine | null {
  if (!todo?.oarSessionId || todo.archivedAt || isTerminalTodoPhase(todo.phase)) return null;
  const machineId = todo.execution?.machineId;
  if (!machineId) return null;
  const found = machines.find((machine) => machine.id === machineId);
  if (!found || found.online) return null;
  return found;
}

export function normalizeHandoffTargets(
  targets: readonly OarHandoffTarget[],
  excludeMachineId?: string | null,
): OarHandoffTarget[] {
  const seen = new Set<string>();
  const result: OarHandoffTarget[] = [];
  for (const target of targets) {
    const id = typeof target.machineId === "string" ? target.machineId.trim() : "";
    const name = typeof target.name === "string" ? target.name.trim() : "";
    if (!id || !name || id === excludeMachineId || seen.has(id)) continue;
    seen.add(id);
    result.push({ machineId: id, name });
  }
  return result;
}

export function formatHandoffError(targetName: string, err: unknown): string {
  const detail = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
  const prefix = t("handoff.switchPrefix");
  const tail = detail ? t("handoff.failedDetail", { detail }) : t("handoff.failedRetry");
  return getLocale().startsWith("zh") ? joinWords(prefix, targetName, tail) : `${prefix} ${targetName} ${tail}`;
}
