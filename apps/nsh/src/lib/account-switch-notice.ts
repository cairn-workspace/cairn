import { t } from "../i18n";
import type { CairnMachine } from "../api/types";
import { selectAccountHostById } from "./accounts";
import { providerName } from "./format";
import {
  accountDisplayName,
  isTaskAccountSwitching,
  type TaskAccountState,
} from "./task-account";

export interface ActiveAccountSwitchEntry {
  readonly key: string;
  readonly machineId: string;
  readonly vendor: string;
  readonly fromAccountId: string;
  readonly sessionIds: readonly string[];
}

export interface AccountSwitchNoticeView {
  readonly visible: boolean;
  readonly message: string;
}

function entryKey(machineId: string, vendor: string, fromAccountId: string): string {
  return `${machineId}:${vendor}:${fromAccountId}`;
}

function readSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0 && !out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}

function sharesSession(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  for (const id of a) {
    if (b.includes(id)) return true;
  }
  return false;
}

export function reduceActiveAccountSwitches(
  current: readonly ActiveAccountSwitchEntry[],
  event: Record<string, unknown>,
): readonly ActiveAccountSwitchEntry[] {
  if (event.type !== "account_switch") return current;
  const machineId = typeof event.machineId === "string" ? event.machineId.trim() : "";
  const vendor = typeof event.vendor === "string" ? event.vendor.trim() : "";
  const fromAccountId = typeof event.fromAccountId === "string" ? event.fromAccountId.trim() : "";
  const state = typeof event.state === "string" ? event.state : "";
  if (!machineId || !vendor || !fromAccountId || !state) return current;
  const sessionIds = readSessionIds(event.sessionIds);
  const key = entryKey(machineId, vendor, fromAccountId);

  if (state === "switching") {
    const existing = current.find((entry) => entry.key === key);
    if (
      existing &&
      existing.sessionIds.length === sessionIds.length &&
      existing.sessionIds.every((id, idx) => id === sessionIds[idx])
    ) {
      return current;
    }
    const filtered = current.filter(
      (entry) =>
        entry.key !== key &&
        !(entry.machineId === machineId && entry.vendor === vendor && sharesSession(entry.sessionIds, sessionIds)),
    );
    return [...filtered, { key, machineId, vendor, fromAccountId, sessionIds }];
  }

  if (state === "switched" || state === "aborted" || state === "blocked" || state === "completed") {
    let changed = false;
    const next: ActiveAccountSwitchEntry[] = [];
    for (const entry of current) {
      const sameVendorHost = entry.machineId === machineId && entry.vendor === vendor;
      if (entry.key === key || (sameVendorHost && sharesSession(entry.sessionIds, sessionIds))) {
        changed = true;
        continue;
      }
      next.push(entry);
    }
    return changed ? next : current;
  }

  return current;
}

export function pruneActiveAccountSwitchesForSession(
  current: readonly ActiveAccountSwitchEntry[],
  sessionId: string,
  stillSwitching: boolean,
): readonly ActiveAccountSwitchEntry[] {
  if (stillSwitching || !sessionId || current.length === 0) return current;
  let changed = false;
  const next: ActiveAccountSwitchEntry[] = [];
  for (const entry of current) {
    if (!entry.sessionIds.includes(sessionId)) {
      next.push(entry);
      continue;
    }
    changed = true;
    const remaining = entry.sessionIds.filter((id) => id !== sessionId);
    if (remaining.length > 0) {
      next.push({ ...entry, sessionIds: remaining });
    }
  }
  return changed ? next : current;
}

function focusedLabelOf(state: TaskAccountState): string {
  if (state.singleModelLimited && state.modelLabel) return state.modelLabel;
  if (state.accounts.length > 1) return state.currentAccountLabel;
  return state.vendorLabel;
}

function entryLabelOf(
  entry: ActiveAccountSwitchEntry,
  machines: readonly CairnMachine[],
  serverHost: CairnMachine | null,
): string {
  const host = selectAccountHostById(machines, serverHost, entry.machineId);
  const accounts = host?.capabilities?.accounts?.[entry.vendor]?.accounts ?? [];
  if (accounts.length > 1) {
    const matched = accounts.find((acc) => acc.id === entry.fromAccountId) ?? null;
    const display = accountDisplayName(matched, entry.fromAccountId);
    if (display) return display;
  }
  const vendor = providerName(entry.vendor);
  if (vendor && host) return vendor;
  return "";
}

function switchingMessage(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return t("accountSwitchNotice.switchingGeneric");
  return t("accountSwitchNotice.switching", { label: trimmed });
}

export function resolveAccountSwitchNotice(input: {
  focusedState: TaskAccountState | null;
  automaticSwitchingEnabled: boolean | null;
  activeSwitches: readonly ActiveAccountSwitchEntry[];
  machines: readonly CairnMachine[];
  serverHost: CairnMachine | null;
}): AccountSwitchNoticeView {
  if (input.focusedState && isTaskAccountSwitching(input.focusedState, input.automaticSwitchingEnabled)) {
    return {
      visible: true,
      message: switchingMessage(focusedLabelOf(input.focusedState)),
    };
  }
  const latest = input.activeSwitches.at(-1);
  if (latest) {
    return {
      visible: true,
      message: switchingMessage(entryLabelOf(latest, input.machines, input.serverHost)),
    };
  }
  return { visible: false, message: "" };
}
