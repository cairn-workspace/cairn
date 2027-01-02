import type { ModelFamilyQuotaGroup } from "../../../../packages/shared/src/models/account-quota-scope";
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorOfProvider,
  accountVendorShowsQuota,
  idOfAccountIdIdentity,
  isAccountVendor,
  providerAliasesOf,
  providerSourceOfVendor,
} from "../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine, CairnTodoExecution, MachineAccountEntry, MachineAccountWindow, MachineVendorAccounts } from "../api/types";
import { type I18nKey, t } from "../i18n";
import { formatQuotaPercent, formatQuotaResetAbsolute, formatQuotaResetCountdown } from "./format";

export function accountVendorOf(source: string): string | null {
  return accountVendorOfProvider(source);
}

export const sourceOfVendor = (vendor: string) => providerSourceOfVendor(vendor);

export function selectRunnerAccountHosts(
  machines: readonly CairnMachine[] | null | undefined,
  serverHostId: string,
): CairnMachine[] {
  return (machines ?? []).filter((host) => host.id !== serverHostId);
}

export function selectOnlineAccountHosts(
  machines: readonly CairnMachine[] | null | undefined,
  serverHostId: string,
): CairnMachine[] {
  return selectRunnerAccountHosts(machines, serverHostId).filter((host) => Boolean(host.online));
}

export function selectAccountDisplayHosts(
  machines: readonly CairnMachine[] | null | undefined,
  serverHost: CairnMachine | null,
  serverHostId: string,
): CairnMachine[] {
  const runnerHosts = selectRunnerAccountHosts(machines, serverHostId);
  const hasServerAccounts =
    serverHost !== null &&
    Object.values(serverHost.capabilities?.accounts ?? {}).some((slot) => Boolean(slot && slot.accounts.length > 0));
  return [...runnerHosts, ...(hasServerAccounts && serverHost ? [serverHost] : [])];
}

export function selectAccountHostById(
  machines: readonly CairnMachine[],
  serverHost: CairnMachine | null,
  hostId: string | null,
): CairnMachine | null {
  if (!hostId) return null;
  const direct = machines.find((machine) => machine.id === hostId);
  if (direct) return direct;
  return serverHost?.id === hostId ? serverHost : null;
}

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
  const vendor = accountVendorOf(sourceKey);
  if (!vendor || configuredProviderKeys.has(sourceKey)) return false;
  return accountsOnHosts(hosts, vendor).length > 0 && connectedAccountsOnHosts(hosts, vendor).length === 0;
}

export function isNonRunnableModelSource(
  sourceKey: string,
  catalog: readonly { key: string; runnable?: boolean }[],
): boolean {
  const aliases = new Set<string>(providerAliasesOf(sourceKey));
  const matches = catalog.filter(
    (g) => g.key !== "favorites" && g.key !== "auto" && aliases.has(g.key.trim().toLowerCase()),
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
  const supportsQuota = resolvedVendor ? accountVendorShowsQuota(resolvedVendor) : true;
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

const GOOGLE_AI_PLAN_PREFIX = /^google\s+(?=ai\b)/i;

export function compactAccountPlan(plan: string | null | undefined): string | null {
  const trimmed = plan?.trim() ?? "";
  if (!trimmed) return null;
  return trimmed.replace(GOOGLE_AI_PLAN_PREFIX, "").trim() || trimmed;
}

export interface ExecutionAccountParts {
  label: string | null;
  plan: string | null;
}

export function executionAccountParts(
  execution: CairnTodoExecution | null | undefined,
): ExecutionAccountParts | null {
  if (!execution) return null;
  const id = execution.accountId?.trim() ?? "";
  const label = execution.accountLabel?.trim() ?? "";
  const identity = execution.accountIdentity?.trim() ?? "";
  const rawPlan = execution.accountPlan?.trim() ?? "";
  const plan = compactAccountPlan(rawPlan);
  if (!id && !label && !identity && !plan) return null;
  const vendor = execution.provider?.trim() || execution.runtime?.trim() || undefined;
  const primary =
    id || label || identity
      ? accountDisplay(
          {
            id: id || label || identity,
            label,
            identity: identity || undefined,
            state: "signed-in",
          },
          vendor,
        ).primary.trim()
      : "";
  if (!primary) return plan ? { label: null, plan } : null;
  if (!plan) return { label: primary, plan: null };
  const lowerPrimary = primary.toLowerCase();
  if (lowerPrimary.includes(plan.toLowerCase()) || lowerPrimary.includes(rawPlan.toLowerCase())) {
    return { label: primary, plan: null };
  }
  return { label: primary, plan };
}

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

export type AccountQuotaPoolId = ModelFamilyQuotaGroup;

type AccountQuotaPeriod = "fiveHour" | "weekly" | "other";

interface QuotaWindowEntry {
  line: QuotaLine;
  pool: AccountQuotaPoolId | null;
  period: AccountQuotaPeriod;
  /** Counts every model of its pool, not one model. */
  wide: boolean;
}

/**
 * Resolves Antigravity's two shared quota pools: `gemini` (Gemini Models) and `3p`
 * (Claude and GPT models share one pool). Never matches bare "claude" so Claude Code
 * account windows stay single-pool.
 */
export function antigravityPoolOfWindow(w: MachineAccountWindow): AccountQuotaPoolId | null {
  const id = w.id?.toLowerCase() ?? "";
  if (id.startsWith("gemini-")) return "gemini";
  if (id.startsWith("3p-") || id.startsWith("3p")) return "3p";
  const scopeName = w.scope?.kind !== "account" ? w.scope?.name?.trim().toLowerCase() : undefined;
  if (scopeName === "gemini models" || scopeName === "gemini") return "gemini";
  if (scopeName === "claude and gpt models") return "3p";
  const hay = `${w.name ?? ""} ${w.scope?.kind !== "account" ? (w.scope?.name ?? "") : ""}`.toLowerCase();
  if (hay.includes("gemini")) return "gemini";
  if (hay.includes("claude and gpt")) return "3p";
  return null;
}

function quotaWindowPeriod(w: MachineAccountWindow): AccountQuotaPeriod {
  if (w.durationMs === SEVEN_DAY_MS) return "weekly";
  if (w.durationMs === FIVE_HOUR_MS) return "fiveHour";
  const tag = `${w.id ?? ""} ${w.name ?? ""}`.toLowerCase();
  if (tag.includes("weekly") || tag.includes("seven_day")) return "weekly";
  if (tag.includes("5h") || tag.includes("five hour") || tag.includes("five_hour")) return "fiveHour";
  return "other";
}

function visibleQuotaEntries(account: MachineAccountEntry, now: number): QuotaWindowEntry[] {
  return (account.usage?.windows ?? []).flatMap((w, i) => {
    if (typeof w.usedPercent !== "number" || hasResetPassed(w, now)) return [];
    const left = Math.round(Math.max(0, Math.min(100, 100 - w.usedPercent)) * 10) / 10;
    const pool = antigravityPoolOfWindow(w);
    return [
      {
        pool,
        period: quotaWindowPeriod(w),
        wide: pool !== null || w.scope?.kind !== "model",
        line: {
          id: w.id ?? w.name ?? String(i),
          label: quotaPeriod(w),
          left,
          leftText: formatQuotaPercent(left),
          reset: formatQuotaResetCountdown(w.resetsAt, now),
          resetTitle: formatQuotaResetAbsolute(w.resetsAt, now),
        },
      },
    ];
  });
}

export function quotaLines(account: MachineAccountEntry, now: number = Date.now()): QuotaLine[] {
  return visibleQuotaEntries(account, now).map((e) => e.line);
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

export const QUOTA_ROW_HEIGHT_PX = 18;

/**
 * What an account shows about its quota: windows the provider reported, the way
 * back in when it is signed out, or nothing. An account without numbers, for
 * whatever reason, shows nothing.
 */
export type AccountQuotaBodyModel =
  | { kind: "none" }
  | { kind: "auth" }
  | { kind: "rows"; rows: readonly QuotaLine[]; all: readonly QuotaLine[] };

const POOL_ORDER: readonly (AccountQuotaPoolId | null)[] = ["gemini", "3p", null];
const PERIOD_ORDER: readonly AccountQuotaPeriod[] = ["fiveHour", "other", "weekly"];
const POOL_NAME: Readonly<Record<AccountQuotaPoolId, string>> = { gemini: "Gemini", "3p": "Claude/GPT" };
const MAX_QUOTA_ROWS = 4;

function quotaRowLine(entry: QuotaWindowEntry): QuotaLine {
  if (entry.pool === null) return entry.line;
  const period =
    entry.period === "weekly" ? t("libAccounts.period.weekly") : t("libAccounts.period.fiveHours");
  return { ...entry.line, label: `${POOL_NAME[entry.pool]} · ${period}` };
}

export function accountQuotaBodyModel(
  account: MachineAccountEntry,
  supportsQuota = true,
  now: number = Date.now(),
): AccountQuotaBodyModel {
  if (!supportsQuota) return { kind: "none" };
  const entries = visibleQuotaEntries(account, now);
  if (entries.length === 0) {
    return QUOTA_AUTH_TROUBLE_STATES.has(account.state ?? "") ? { kind: "auth" } : { kind: "none" };
  }
  const ordered = [...entries].sort(
    (a, b) =>
      POOL_ORDER.indexOf(a.pool) - POOL_ORDER.indexOf(b.pool) ||
      PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period) ||
      Number(b.wide) - Number(a.wide),
  );
  // A used-up week makes the shorter windows of the same models unusable.
  const usedUp = new Set(
    ordered.filter((e) => e.wide && e.period === "weekly" && e.line.left === 0).map((e) => e.pool),
  );
  // One model's own window stays in the tooltip when a wide one has the same period.
  const rows = ordered.filter((entry) => {
    if (entry.period !== "weekly" && usedUp.has(entry.pool)) return false;
    return entry.wide || !ordered.some((e) => e.wide && e.pool === entry.pool && e.period === entry.period);
  });
  return {
    kind: "rows",
    rows: rows.slice(0, MAX_QUOTA_ROWS).map(quotaRowLine),
    all: ordered.map(quotaRowLine),
  };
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

const DIRECTORY_ISOLATED_ACCOUNT_VENDORS = new Set<string>(["antigravity", "claude", "codex"]);

export function removeAccountDescriptionKey(
  vendor: string,
  account: Pick<MachineAccountEntry, "hostLogin">,
): "accountParts.removeDescriptionHostLogin" | "accountParts.removeDescriptionLocal" {
  const canonical = accountVendorOf(vendor) ?? vendor;
  return account.hostLogin && !DIRECTORY_ISOLATED_ACCOUNT_VENDORS.has(canonical)
    ? "accountParts.removeDescriptionHostLogin"
    : "accountParts.removeDescriptionLocal";
}

export type DoubaoEmptyModelsReason =
  | { kind: "probe-error"; detail: string | null }
  | { kind: "empty" };

export function doubaoEmptyModelsReason(
  hosts: readonly CairnMachine[],
): DoubaoEmptyModelsReason {
  const connected = connectedAccountsOnHosts(hosts, "doubao");
  const candidateHosts = connected.length > 0 ? connected.map((c) => c.host) : hosts;
  for (const host of candidateHosts) {
    const acpAgent = host.capabilities?.acp?.agents?.find((agent) => agent.id === "doubao");
    if (acpAgent) {
      const err = acpAgent.error?.trim() || null;
      if (acpAgent.status !== "available" || err) {
        return { kind: "probe-error", detail: err };
      }
    }
    const runtimeEntry = host.capabilities?.runtimes?.find((entry) => entry.runtime === "doubao");
    const runtimeErr = runtimeEntry?.error?.trim() || null;
    if (runtimeErr) {
      return { kind: "probe-error", detail: runtimeErr };
    }
  }
  return { kind: "empty" };
}
