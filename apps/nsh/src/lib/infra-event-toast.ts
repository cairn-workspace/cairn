import {
  ACCOUNT_SWITCHED_KIND,
  accountVendorSchema,
} from "../../../../packages/shared/src/models/runner-accounts";
import { SSE_EVENT_TYPES } from "../../../../packages/shared/src/protocol/sse";
import type { CairnBootstrap, MachineOfflineReason } from "../api/types";
import { t } from "../i18n";
import { accountSwitchedHeadline } from "./format";
import { runnerOfflineTitle } from "./machine-offline";
import type { ToastTone } from "./toast";

export interface InfraEventToast {
  readonly message: string;
  readonly tone: ToastTone;
}

export function infraEventToast(
  boot: Pick<CairnBootstrap, "machines"> | null,
  event: Record<string, unknown>,
): InfraEventToast | null {
  if (!boot) return null;
  if (event.type === SSE_EVENT_TYPES.machinePresence) {
    const machineId = typeof event.machineId === "string" ? event.machineId : "";
    if (!machineId || typeof event.online !== "boolean") return null;
    const prev = boot.machines.find((m) => m.id === machineId);
    if (!prev || prev.online === event.online) return null;
    const name = prev.name?.trim() || prev.id;
    if (event.online) {
      return { message: t("convParts.runnerOnline", { name }), tone: "ok" };
    }
    const reason =
      typeof event.offlineReason === "string"
        ? (event.offlineReason as MachineOfflineReason)
        : null;
    return { message: runnerOfflineTitle(name, reason), tone: "warn" };
  }
  if (
    event.type === "account_switch" &&
    event.state === "switched" &&
    event.automatic === true &&
    typeof event.machineId === "string" &&
    typeof event.fromAccountId === "string" &&
    typeof event.toAccountId === "string"
  ) {
    const parsedVendor = accountVendorSchema.safeParse(event.vendor);
    if (!parsedVendor.success) return null;
    const vendor = parsedVendor.data;
    const host = boot.machines.find((m) => m.id === event.machineId);
    const pool = host?.capabilities?.accounts?.[vendor];
    const fromLabel =
      pool?.accounts.find((a) => a.id === event.fromAccountId)?.label || event.fromAccountId;
    const toLabel =
      pool?.accounts.find((a) => a.id === event.toAccountId)?.label || event.toAccountId;
    const moved = Array.isArray(event.sessionIds) ? event.sessionIds.length : 0;
    return {
      message: accountSwitchedHeadline({
        kind: ACCOUNT_SWITCHED_KIND,
        machineId: event.machineId,
        machineName: host?.name?.trim() || event.machineId,
        vendor,
        fromLabel,
        toLabel,
        automatic: true,
        moved,
      }),
      tone: "info",
    };
  }
  return null;
}
