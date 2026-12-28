import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorReportsQuota,
  idOfAccountIdIdentity,
  isAccountVendor,
  PROVIDER_SOLD_BY,
} from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry, MachineAccountWindow, MachineVendorAccounts } from "../api/types";
import { type I18nKey, t } from "../i18n";
import { formatQuotaPercent, formatQuotaResetAbsolute, formatQuotaResetCountdown } from "./format";

const VENDOR_OF_SOURCE: Record<string, string> = {
  "acp:doubao": "doubao",
  "claude-code": "claude",
  "openai-codex": "codex",
  "github-copilot": "copilot",
  grok: "xai",
};

const SOURCE_OF_VENDOR: Record<string, string> = { doubao: "acp:doubao", xai: "grok", copilot: "github-copilot" };

export function accountVendorOf(source: string): string | null {
  const vendor = VENDOR_OF_SOURCE[source] ?? source;
  return isAccountVendor(vendor) ? vendor : null;
}

export const sourceOfVendor = (vendor: string) => SOURCE_OF_VENDOR[vendor] ?? vendor;

export interface HostAccounts {
  host: CairnMachine;
  slot: MachineVendorAccounts;
}

export function accountsOnHosts(hosts: readonly CairnMachine[], vendor: string): HostAccounts[] {
  return hosts.flatMap((host) => {
    const slot = host.capabilities?.accounts?.[vendor];
    return slot && (slot.accounts.length > 0 || slot.detected) ? [{ host, slot }] : [];
  });
}

export function connectedAccountsOnHosts(hosts: readonly CairnMachine[], vendor: string): HostAccounts[] {
  return hosts.flatMap((host) => {
    const slot = host.capabilities?.accounts?.[vendor];
    return slot && slot.accounts.length > 0 ? [{ host, slot }] : [];
  });
}

export function configuredProviderKeySet(
  providers: readonly { id?: string; providerId?: string }[] | null | undefined,
): Set<string> {
  const keys = new Set<string>();
  for (const provider of providers ?? []) {
    if (provider.providerId) keys.add(provider.providerId);
    if (provider.id) keys.add(provider.id);
  }
  return keys;
}

export function isUnconnectedVendorSource(
  sourceKey: string,
  configuredProviderKeys: ReadonlySet<string>,
  hosts: readonly CairnMachine[],
): boolean {
  const canonical = PROVIDER_SOLD_BY[sourceKey] ?? sourceKey;
  const vendor = accountVendorOf(canonical);
  if (!vendor || configuredProviderKeys.has(sourceKey)) return false;
  return accountsOnHosts(hosts, vendor).length > 0 && connectedAccountsOnHosts(hosts, vendor).length === 0;
}

export function isNonRunnableModelSource(
  sourceKey: string,
  catalog: readonly { key: string; runnable?: boolean }[],
): boolean {
  const aliases = new Set<string>([sourceKey]);
  if (sourceKey === "claude-code") aliases.add("claude");
  else if (sourceKey === "claude") aliases.add("claude-code");
  const matches = catalog.filter(
    (g) => g.key !== "favorites" && g.key !== "auto" && aliases.has(g.key),
  );
  return matches.length > 0 && matches.every((g) => g.runnable !== true);
}

export const canSignIn = (host: CairnMachine, vendor: string) => {
  const slot = host.capabilities?.accounts?.[vendor];
  return Boolean(host.online && slot && (slot.detected || slot.canSignIn !== false));
};

export interface AccountDisplay {
  primary: string;
  secondary: string | null;
  supportsQuota: boolean;
}

export function accountDisplay(account: MachineAccountEntry, vendor?: string): AccountDisplay {
  const resolvedVendor = vendor && isAccountVendor(vendor) ? (vendor as AccountVendor) : null;
  const vendorLabel = resolvedVendor ? ACCOUNT_VENDOR_NAMES[resolvedVendor] : null;
  const rawIdentity = account.identity?.trim() ?? "";
  const isRawId = rawIdentity.length > 0 && idOfAccountIdIdentity(rawIdentity) !== null;
  const cleanIdentity = rawIdentity.length > 0 && !isRawId ? rawIdentity : null;
  const rawLabel = account.label?.trim() ?? "";
  const isCustomLabel =
    rawLabel.length > 0 &&
    rawLabel !== account.id &&
    rawLabel !== rawIdentity &&
    (!cleanIdentity || rawLabel !== vendorLabel);
  const supportsQuota = resolvedVendor ? accountVendorReportsQuota(resolvedVendor) : true;
  if (isCustomLabel) {
    return {
      primary: rawLabel,
      secondary: cleanIdentity,
      supportsQuota,
    };
  }
  if (cleanIdentity) {
    return { primary: cleanIdentity, secondary: null, supportsQuota };
  }
  return {
    primary: rawLabel || vendorLabel || account.id,
    secondary: null,
    supportsQuota,
  };
}

export const accountTitle = (account: MachineAccountEntry, vendor?: string) =>
  accountDisplay(account, vendor).primary;

const STATE_KEYS: Record<string, I18nKey> = {
  limited: "libAccounts.state.limited",
  expired: "libAccounts.state.expired",
  "needs-sign-in": "libAccounts.state.needsSignIn",
  "signed-out": "libAccounts.state.needsSignIn",
};

export const accountTrouble = (account: MachineAccountEntry) => {
  const key = STATE_KEYS[account.state ?? ""];
  return key ? t(key) : null;
};

export interface QuotaLine {
  id: string;
  label: string;
  left: number;
  leftText: string;
  reset: string;
  resetTitle: string;
}

const ONE_MINUTE_MS = 60_000;
const ONE_HOUR_MS = 3_600_000;
const FIVE_HOUR_MS = 18_000_000;
const ONE_DAY_MS = 86_400_000;
const SEVEN_DAY_MS = 604_800_000;
const MONTH_MIN_MS = 27 * ONE_DAY_MS;
const MONTH_MAX_MS = 32 * ONE_DAY_MS;

export function quotaPeriod(w: MachineAccountWindow) {
  const scope = w.scope?.name?.replace(/ models$/i, "").replace("Claude and GPT", "Claude / GPT");
  let period: string;
  if (w.durationMs === FIVE_HOUR_MS) {
    period = t("libAccounts.period.fiveHours");
  } else if (w.durationMs === SEVEN_DAY_MS) {
    period = t("libAccounts.period.weekly");
  } else if (
    w.id === "monthly" ||
    w.id === "billing_period" ||
    w.name === "monthly" ||
    (w.durationMs !== undefined && w.durationMs >= MONTH_MIN_MS && w.durationMs <= MONTH_MAX_MS)
  ) {
    period = t("libAccounts.period.monthly");
  } else if (w.durationMs === ONE_DAY_MS) {
    period = t("libAccounts.period.daily");
  } else if (w.durationMs !== undefined && w.durationMs > 0) {
    if (w.durationMs % ONE_DAY_MS === 0) period = t("libAccounts.period.days", { count: w.durationMs / ONE_DAY_MS });
    else if (w.durationMs % ONE_HOUR_MS === 0) period = t("libAccounts.period.hours", { count: w.durationMs / ONE_HOUR_MS });
    else if (w.durationMs % ONE_MINUTE_MS === 0) period = t("libAccounts.period.minutes", { count: w.durationMs / ONE_MINUTE_MS });
    else period = w.name ?? t("libAccounts.period.quotaFallback");
  } else {
    period = w.name ?? t("libAccounts.period.quotaFallback");
  }
  return scope ? `${scope} · ${period}` : period;
}

function hasResetPassed(w: MachineAccountWindow, now: number): boolean {
  if (!w.resetsAt) return false;
  const ms = new Date(w.resetsAt).getTime();
  return Number.isFinite(ms) && ms > 0 && ms <= now;
}

export function quotaLines(account: MachineAccountEntry, now: number = Date.now()): QuotaLine[] {
  return (account.usage?.windows ?? []).flatMap((w, i) => {
    if (typeof w.usedPercent !== "number" || hasResetPassed(w, now)) return [];
    const left = Math.round(Math.max(0, Math.min(100, 100 - w.usedPercent)) * 10) / 10;
    return [
      {
        id: w.id ?? w.name ?? String(i),
        label: quotaPeriod(w),
        left,
        leftText: formatQuotaPercent(left),
        reset: formatQuotaResetCountdown(w.resetsAt, now),
        resetTitle: formatQuotaResetAbsolute(w.resetsAt, now),
      },
    ];
  });
}

export function cachedQuotaWindowsAllExpired(account: MachineAccountEntry, now: number = Date.now()): boolean {
  const windows = account.usage?.windows ?? [];
  return windows.length > 0 && quotaLines(account, now).length === 0;
}

export function accountQuotaExhaustedNow(account: MachineAccountEntry, now: number = Date.now()): boolean {
  if (account.state !== "limited" || cachedQuotaWindowsAllExpired(account, now)) return false;
  const lines = quotaLines(account, now);
  return lines.length === 0 || !lines.some((line) => line.left > 0);
}

const QUOTA_AUTH_TROUBLE_STATES = new Set(["expired", "needs-sign-in", "signed-out", "logged-out"]);

export function accountQuotaStatusTagKey(account: MachineAccountEntry, now: number = Date.now()): I18nKey | null {
  if (accountQuotaExhaustedNow(account, now)) return "libAccounts.state.limited";
  if (account.state === "expired") return "libAccounts.state.expired";
  if (QUOTA_AUTH_TROUBLE_STATES.has(account.state ?? "")) return "libAccounts.state.needsSignIn";
  return null;
}

// Single numeric source of truth for the fixed-height quota slot in both UI surfaces.
// Card slot = 2 rows + 1 inner gap = 40px; sidebar slot = 2 rows (no inner gap) = 36px.
export const QUOTA_ROW_HEIGHT_PX = 18;
export const QUOTA_STACK_GAP_PX = 4;
export const QUOTA_BODY_MODELS_HEIGHT_PX = 2 * QUOTA_ROW_HEIGHT_PX + QUOTA_STACK_GAP_PX;
export const QUOTA_BODY_SIDEBAR_HEIGHT_PX = 2 * QUOTA_ROW_HEIGHT_PX;

export type AccountQuotaSlot =
  | { kind: "line"; line: QuotaLine }
  | { kind: "placeholder" };

export type AccountQuotaBodyModel =
  | { kind: "unsupported" }
  | { kind: "syncing" }
  | { kind: "auth" }
  | {
      kind: "rows";
      slot0: AccountQuotaSlot;
      slot1: AccountQuotaSlot;
      allLines: readonly QuotaLine[];
    };

/**
 * Pure, mutually exclusive view-model for the fixed-height quota slot shared by
 * Models settings and the sidebar drill-down. Invariants:
 * - `rows`: exactly two fixed-height slots (`slot0`/`slot1`) plus `allLines` for hover breakdown.
 *   A short window (5h) owns row 0 when present; weekly stays in row 1 so an expiring 5h window
 *   leaves a spacer in row 0 instead of shifting "weekly" up or dropping body height.
 * - `auth`: auth-trouble state with no visible non-expired windows; renders a static re-login
 *   affordance in the same fixed box (never a spinner that fakes probing).
 * - `syncing`: non-auth account without visible windows (never checked, unknown, or all cached
 *   windows past `resetsAt`); renders the fixed two-row loading placeholder in the same box.
 */
export function accountQuotaBodyModel(
  account: MachineAccountEntry,
  supportsQuota = true,
  now: number = Date.now(),
): AccountQuotaBodyModel {
  if (!supportsQuota) return { kind: "unsupported" };
  const lines = quotaLines(account, now);
  if (lines.length > 0) {
    const weeklyIds = new Set<string>();
    (account.usage?.windows ?? []).forEach((w, i) => {
      if (typeof w.usedPercent !== "number" || hasResetPassed(w, now)) return;
      if (w.durationMs === SEVEN_DAY_MS) weeklyIds.add(w.id ?? w.name ?? String(i));
    });
    const shortLines = lines.filter((l) => !weeklyIds.has(l.id));
    const weeklyLines = lines.filter((l) => weeklyIds.has(l.id));

    const primaryShort = shortLines[0];
    const primaryWeekly = weeklyLines[0];
    let slot0: AccountQuotaSlot = { kind: "placeholder" };
    let slot1: AccountQuotaSlot = { kind: "placeholder" };
    if (primaryShort) {
      slot0 = { kind: "line", line: primaryShort };
      const secondLine = primaryWeekly ?? shortLines[1];
      if (secondLine) slot1 = { kind: "line", line: secondLine };
    } else if (primaryWeekly) {
      slot1 = { kind: "line", line: primaryWeekly };
    }
    return { kind: "rows", slot0, slot1, allLines: lines };
  }
  if (account.state && QUOTA_AUTH_TROUBLE_STATES.has(account.state)) {
    return { kind: "auth" };
  }
  return { kind: "syncing" };
}

export function showQuotaSyncingPlaceholder(
  account: MachineAccountEntry,
  supportsQuota = true,
  now: number = Date.now(),
): boolean {
  if (!supportsQuota) return false;
  if (quotaLines(account, now).length > 0) return false;
  if (account.state && QUOTA_AUTH_TROUBLE_STATES.has(account.state)) return false;
  return cachedQuotaWindowsAllExpired(account, now) || account.state === "signed-in";
}

export function pruneAccountFromMap<T extends Record<string, MachineVendorAccounts | undefined>>(
  accounts: T | null | undefined,
  vendor: string,
  accountId: string,
): T | null {
  if (!accounts) return null;
  const slot = accounts[vendor];
  if (!slot) return accounts;
  const remaining = slot.accounts.filter((entry) => entry.id !== accountId);
  if (remaining.length === slot.accounts.length) return accounts;
  const nextActive =
    slot.activeAccountId === accountId ? (remaining[0]?.id ?? null) : slot.activeAccountId;
  return {
    ...accounts,
    [vendor]: {
      ...slot,
      activeAccountId: nextActive,
      accounts: remaining,
    },
  } as T;
}

export function pruneMachineAccountFromBootstrap<T extends { machines: readonly CairnMachine[] }>(
  boot: T | null | undefined,
  hostId: string,
  vendor: string,
  accountId: string,
): T | null {
  if (!boot) return null;
  let changed = false;
  const machines = boot.machines.map((machine) => {
    if (machine.id !== hostId) return machine;
    const current = machine.capabilities?.accounts;
    const nextAccounts = pruneAccountFromMap(current, vendor, accountId);
    if (!nextAccounts || nextAccounts === current) return machine;
    changed = true;
    return {
      ...machine,
      capabilities: {
        ...machine.capabilities,
        accounts: nextAccounts,
      },
    };
  });
  return changed ? { ...boot, machines } : boot;
}
