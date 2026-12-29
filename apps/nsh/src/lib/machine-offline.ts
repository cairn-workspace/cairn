import type { MachineOfflineReason } from "../../../../packages/shared/src/protocol/machine";
import { t } from "../i18n";

export function normalizeOfflineReason(value: unknown): MachineOfflineReason | null {
  if (value === "closed" || value === "asleep" || value === "connection_lost") {
    return value;
  }
  return null;
}

export function machineOfflineLabel(reason?: MachineOfflineReason | null): string {
  if (reason === "closed") return t("format.machine.closed");
  if (reason === "asleep") return t("format.machine.asleep");
  if (reason === "connection_lost") return t("format.machine.connectionLost");
  return t("format.machine.offline");
}

export function machineOfflineAgeLabel(
  reason?: MachineOfflineReason | null,
  age?: string | null,
): string {
  const state = machineOfflineLabel(reason);
  if (!age) return state;
  return t("format.machine.offlineStateAge", { state, age });
}

export function machineOfflineCheckHint(reason?: MachineOfflineReason | null): string | null {
  if (reason === "connection_lost") return t("format.machine.connectionLostHint");
  return null;
}

export function runnerOfflineTitle(name: string, reason?: MachineOfflineReason | null): string {
  if (reason === "closed") return t("convParts.runnerClosed", { name });
  if (reason === "asleep") return t("convParts.runnerAsleep", { name });
  if (reason === "connection_lost") return t("convParts.runnerConnectionLost", { name });
  return t("convParts.runnerOffline", { name });
}
