import type { CairnBootstrap, CairnOarSession } from "../api/types";
import { t } from "../i18n";
import { accountVendorOf } from "./accounts";
import { providerName } from "./format";

export interface ActiveAccountSwitch {
  readonly key: string;
  readonly machineId: string;
  readonly vendor: string;
  readonly fromAccountId?: string;
  readonly fromLabel: string;
  readonly sessionIds: readonly string[];
}

const TERMINAL_SWITCH_STATES = new Set(["switched", "completed", "aborted", "blocked"]);

function stringIdsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function resolveAccountLabel(
  boot: Pick<CairnBootstrap, "machines"> | null,
  machineId: string,
  vendor: string,
  accountId: string | undefined,
): string {
  const host = boot?.machines.find((m) => m.id === machineId);
  const pool = host?.capabilities?.accounts?.[vendor];
  if (accountId) {
    const found = pool?.accounts.find((a) => a.id === accountId);
    if (found?.label?.trim()) return found.label.trim();
    if (found?.identity?.trim()) return found.identity.trim();
  }
  const vendorTitle = providerName(vendor);
  if (vendorTitle) return vendorTitle;
  return accountId ?? vendor;
}

export function reduceActiveAccountSwitches(
  prev: readonly ActiveAccountSwitch[],
  event: Record<string, unknown>,
  boot: Pick<CairnBootstrap, "machines"> | null,
): readonly ActiveAccountSwitch[] {
  if (event.type !== "account_switch") return prev;
  const state = typeof event.state === "string" ? event.state : "";
  const machineId = typeof event.machineId === "string" ? event.machineId : "";
  const vendor = typeof event.vendor === "string" ? event.vendor : "";
  const sessionIds = stringIdsOf(event.sessionIds);

  if (state === "switching") {
    if (event.automatic === false || !machineId || !vendor) return prev;
    const fromAccountId = typeof event.fromAccountId === "string" ? event.fromAccountId : undefined;
    const key = `${machineId}:${vendor}`;
    const entry: ActiveAccountSwitch = {
      key,
      machineId,
      vendor,
      ...(fromAccountId ? { fromAccountId } : {}),
      fromLabel: resolveAccountLabel(boot, machineId, vendor, fromAccountId),
      sessionIds,
    };
    const index = prev.findIndex((item) => item.key === key);
    if (index === -1) return [...prev, entry];
    const next = [...prev];
    next[index] = entry;
    return next;
  }

  if (TERMINAL_SWITCH_STATES.has(state)) {
    const key = machineId && vendor ? `${machineId}:${vendor}` : "";
    const sessionSet = new Set(sessionIds);
    const next = prev.filter((item) => {
      if (key && item.key === key) return false;
      if (sessionSet.size > 0 && item.sessionIds.some((id) => sessionSet.has(id))) return false;
      return true;
    });
    return next.length === prev.length ? prev : next;
  }

  return prev;
}

export function matchesTerminalAccountSwitch(
  session: CairnOarSession | null | undefined,
  event: Record<string, unknown>,
): boolean {
  if (!session?.switchingAccount) return false;
  if (event.type !== "account_switch") return false;
  const state = typeof event.state === "string" ? event.state : "";
  if (!TERMINAL_SWITCH_STATES.has(state)) return false;
  const sessionIds = stringIdsOf(event.sessionIds);
  if (sessionIds.includes(session.id)) return true;
  const machineId = typeof event.machineId === "string" ? event.machineId : "";
  const vendor = typeof event.vendor === "string" ? event.vendor : "";
  const sessionVendor = session.account?.vendor ?? accountVendorOf(session.runtime) ?? "";
  return Boolean(machineId && vendor && session.machineId === machineId && sessionVendor === vendor);
}

export function accountSwitchesFromSessions(
  sessions: readonly (CairnOarSession | null | undefined)[],
  boot: Pick<CairnBootstrap, "machines"> | null,
): ActiveAccountSwitch[] {
  const seen = new Set<string>();
  const out: ActiveAccountSwitch[] = [];
  for (const session of sessions) {
    if (!session?.switchingAccount) continue;
    const vendor = session.account?.vendor ?? accountVendorOf(session.runtime) ?? "";
    if (!vendor) continue;
    const machineId = session.machineId ?? "";
    const key = machineId ? `${machineId}:${vendor}` : `session:${session.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fromAccountId = session.account?.accountId ?? undefined;
    out.push({
      key,
      machineId,
      vendor,
      ...(fromAccountId ? { fromAccountId } : {}),
      fromLabel: resolveAccountLabel(boot, machineId, vendor, fromAccountId),
      sessionIds: [session.id],
    });
  }
  return out;
}

export function resolveAccountSwitchNoticeMessage(input: {
  readonly activeSwitches: readonly ActiveAccountSwitch[];
  readonly sessions?: readonly (CairnOarSession | null | undefined)[];
  readonly boot: Pick<CairnBootstrap, "machines"> | null;
}): string | null {
  const merged = new Map<string, ActiveAccountSwitch>();
  for (const item of input.activeSwitches) merged.set(item.key, item);
  for (const item of accountSwitchesFromSessions(input.sessions ?? [], input.boot)) {
    if (!merged.has(item.key)) merged.set(item.key, item);
  }
  const first = merged.values().next().value;
  if (!first) return null;
  return t("accountSwitchNotice.switching", { label: first.fromLabel });
}
