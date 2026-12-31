import type { ModelFamilyQuotaGroup } from "../../../../packages/shared/src/models/account-quota-scope";
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorOfProvider,
  accountVendorReportsQuota,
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

interface QuotaWindowEntry {
  line: QuotaLine;
  pool: AccountQuotaPoolId | null;
  period: "fiveHour" | "weekly" | "other";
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

function quotaWindowPeriod(w: MachineAccountWindow): "fiveHour" | "weekly" | "other" {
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
    return [
      {
        pool: antigravityPoolOfWindow(w),
        period: quotaWindowPeriod(w),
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

// Single numeric source of truth for quota slot heights in both UI surfaces.
// Slot count and order are derived from the provider's quota schema (Antigravity has
// two pools x two periods = 4 semantic slots, Starter 1; CodeBuddy has one cycle
// slot; Claude/Codex single-pool 5h+weekly providers have 2; Doubao shows its real
// reported windows), never from arbitrary response order.
export const QUOTA_ROW_HEIGHT_PX = 18;
export const QUOTA_STACK_GAP_PX = 4;

interface QuotaSlotSpec {
  key: string;
  pool: AccountQuotaPoolId | null;
  period: "fiveHour" | "weekly";
  label: string;
}

export type AccountQuotaSlot =
  | { kind: "line"; line: QuotaLine }
  | { kind: "placeholder"; key: string; label: string };

export type AccountQuotaBodyModel =
  | { kind: "unsupported"; slotCount: number }
  | { kind: "syncing"; slotCount: number }
  | {
      kind: "notice";
      noticeKind: "cooldown" | "failed" | "idle" | "webAuth";
      retryAfterSec?: number;
      slotCount: number;
    }
  | { kind: "auth"; slotCount: number }
  | {
      kind: "rows";
      slots: readonly AccountQuotaSlot[];
      allLines: readonly QuotaLine[];
    };

/**
 * Starter-tier Antigravity quota only exposes a single Gemini weekly window
 * (no 5h or Claude/GPT buckets). Gate weekly-only slots strictly on a confirmed
 * Starter `plan` badge so partial reads on Pro or unknown-tier accounts never
 * collapse the 4-slot schema.
 */
function isAntigravityWeeklyOnlySchema(account: MachineAccountEntry): boolean {
  const plan = account.plan?.toLowerCase() ?? "";
  if (plan.includes("pro") || plan.includes("ultra")) return false;
  return plan.includes("starter");
}

function isDualPoolQuotaAccount(account: MachineAccountEntry, vendor?: string): boolean {
  if (vendor === "antigravity") return true;
  return (account.usage?.windows ?? []).some((w) => antigravityPoolOfWindow(w) !== null);
}

function usesSingleCycleSlotSchema(vendor?: string): boolean {
  return vendor === "codebuddy";
}

const DOUBAO_MAX_QUOTA_ROWS = 4;

function quotaSlotSpecs(account: MachineAccountEntry, vendor?: string): readonly QuotaSlotSpec[] {
  const fiveH = t("libAccounts.period.fiveHours");
  const weekly = t("libAccounts.period.weekly");
  if (vendor === "antigravity" && isAntigravityWeeklyOnlySchema(account)) {
    return [{ key: "gemini:week", pool: "gemini", period: "weekly", label: `Gemini · ${weekly}` }];
  }
  if (isDualPoolQuotaAccount(account, vendor)) {
    return [
      { key: "gemini:5h", pool: "gemini", period: "fiveHour", label: `Gemini · ${fiveH}` },
      { key: "gemini:week", pool: "gemini", period: "weekly", label: `Gemini · ${weekly}` },
      { key: "3p:5h", pool: "3p", period: "fiveHour", label: `Claude/GPT · ${fiveH}` },
      { key: "3p:week", pool: "3p", period: "weekly", label: `Claude/GPT · ${weekly}` },
    ];
  }
  if (usesSingleCycleSlotSchema(vendor)) {
    return [{ key: "cycle", pool: null, period: "fiveHour", label: t("libAccounts.period.quotaFallback") }];
  }
  return [
    { key: "short", pool: null, period: "fiveHour", label: fiveH },
    { key: "weekly", pool: null, period: "weekly", label: weekly },
  ];
}

export function accountQuotaSlotCount(
  account: MachineAccountEntry,
  vendor?: string,
  now: number = Date.now(),
): number {
  if (vendor === "doubao" && !isDualPoolQuotaAccount(account, vendor)) {
    const count = visibleQuotaEntries(account, now).length;
    return count > 0 ? Math.min(count, DOUBAO_MAX_QUOTA_ROWS) : 1;
  }
  return quotaSlotSpecs(account, vendor).length;
}

export function accountQuotaBodyHeightPx(slotCount: number, gapPx: number): number {
  return slotCount * QUOTA_ROW_HEIGHT_PX + Math.max(0, slotCount - 1) * gapPx;
}

function lineSlot(entry: QuotaWindowEntry, label?: string): AccountQuotaSlot {
  return { kind: "line", line: label === undefined ? entry.line : { ...entry.line, label } };
}

function placeholderSlot(spec: QuotaSlotSpec): AccountQuotaSlot {
  return { kind: "placeholder", key: spec.key, label: spec.label };
}

/**
 * Pure, mutually exclusive view-model for the fixed-height quota slot shared by
 * Models settings and the sidebar drill-down. Invariants:
 * - Slot count and positions come from the provider's quota schema
 *   (`quotaSlotSpecs` / `accountQuotaSlotCount`): full Antigravity has 4 semantic slots
 *   in canonical order (Gemini 5h, Gemini weekly, Claude/GPT 5h, Claude/GPT weekly),
 *   weekly-only Starter Antigravity has 1 slot, CodeBuddy has 1 cycle slot, Doubao
 *   renders its live windows (1 compact line when none are loaded), and other
 *   single-pool providers (Claude, Codex) have 2 slots.
 * - A slot's mapping never depends on server array order or sibling expiry.
 * - `auth` / `syncing` / `notice` / `unsupported` also report `slotCount` so
 *   callers render inside the schema-sized outer box (zero CLS).
 * - `syncing` (spinner) is only used while `quotaSync.refreshing` is true or for
 *   legacy callers without `quotaSync` on non-Doubao vendors. Doubao never spins
 *   indefinitely when `quotaSync` is absent or failed; `lastError: 'auth'` maps to
 *   `noticeKind: 'webAuth'` before cooldown text so users see the scan action.
 */
export function accountQuotaBodyModel(
  account: MachineAccountEntry,
  supportsQuota = true,
  now: number = Date.now(),
  vendor?: string,
): AccountQuotaBodyModel {
  const specs = quotaSlotSpecs(account, vendor);
  if (!supportsQuota) return { kind: "unsupported", slotCount: specs.length };
  const entries = visibleQuotaEntries(account, now);
  if (entries.length === 0) {
    if (account.state && QUOTA_AUTH_TROUBLE_STATES.has(account.state)) {
      return { kind: "auth", slotCount: specs.length };
    }
    const sync = account.quotaSync;
    if (vendor === "doubao" && !isDualPoolQuotaAccount(account, vendor)) {
      const dSlotCount = 1;
      if (sync?.refreshing === true) {
        return { kind: "syncing", slotCount: dSlotCount };
      }
      if (sync?.lastError === "auth") {
        return { kind: "notice", noticeKind: "webAuth", slotCount: dSlotCount };
      }
      if (sync) {
        const retryMs = (sync.nextRetryAt ?? 0) - now;
        if (sync.lastError && sync.lastError !== "unsupported" && retryMs > 0) {
          return {
            kind: "notice",
            noticeKind: "cooldown",
            retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)),
            slotCount: dSlotCount,
          };
        }
        if (sync.lastError === "failed" || sync.lastError === "timeout" || sync.lastError === "rate_limited") {
          return { kind: "notice", noticeKind: "failed", slotCount: dSlotCount };
        }
        if (retryMs > 0) {
          return {
            kind: "notice",
            noticeKind: "cooldown",
            retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)),
            slotCount: dSlotCount,
          };
        }
      }
      return { kind: "notice", noticeKind: "webAuth", slotCount: dSlotCount };
    }
    if (sync !== undefined && sync !== null && sync.refreshing !== true) {
      const retryMs = (sync.nextRetryAt ?? 0) - now;
      if (retryMs > 0) {
        return {
          kind: "notice",
          noticeKind: "cooldown",
          retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)),
          slotCount: specs.length,
        };
      }
      if (sync.lastError) {
        return { kind: "notice", noticeKind: "failed", slotCount: specs.length };
      }
      return { kind: "notice", noticeKind: "idle", slotCount: specs.length };
    }
    return { kind: "syncing", slotCount: specs.length };
  }
  if (isDualPoolQuotaAccount(account, vendor)) {
    const assigned: Record<string, AccountQuotaSlot> = {};
    const used = new Set<QuotaWindowEntry>();
    // Pass 1: match pool + period identity (5h may fall back to another period in same pool).
    for (const spec of specs) {
      const exact = entries.find(
        (e) => !used.has(e) && e.pool === spec.pool && e.period === spec.period,
      );
      const fallback =
        !exact && spec.period === "fiveHour"
          ? entries.find((e) => !used.has(e) && e.pool === spec.pool && e.period === "other")
          : undefined;
      const found = exact ?? fallback;
      if (found) {
        used.add(found);
        assigned[spec.key] = lineSlot(found, spec.label);
      }
    }
    // Pass 2: live windows lacking pool metadata still fill their matching period slots in
    // deterministic order, so no live window is ever hidden just because pool tags are absent.
    const fillGroup = (group: readonly QuotaWindowEntry[], wantPeriod: "fiveHour" | "weekly") => {
      let cursor = 0;
      for (const spec of specs) {
        if (cursor >= group.length) break;
        if (assigned[spec.key] || spec.period !== wantPeriod) continue;
        const entry = group[cursor];
        cursor += 1;
        if (!entry) continue;
        used.add(entry);
        assigned[spec.key] = lineSlot(entry);
      }
    };
    const unusedSorted = (weekly: boolean) =>
      entries
        .filter((e) => !used.has(e) && (e.period === "weekly") === weekly)
        .sort((a, b) => a.line.id.localeCompare(b.line.id));
    fillGroup(unusedSorted(false), "fiveHour");
    fillGroup(unusedSorted(true), "weekly");
    const slots = specs.map((spec) => assigned[spec.key] ?? placeholderSlot(spec));
    return { kind: "rows", slots, allLines: entries.map((e) => e.line) };
  }
  if (vendor === "doubao" && !isDualPoolQuotaAccount(account, vendor)) {
    return {
      kind: "rows",
      slots: entries.slice(0, DOUBAO_MAX_QUOTA_ROWS).map((e) => lineSlot(e)),
      allLines: entries.map((e) => e.line),
    };
  }
  if (usesSingleCycleSlotSchema(vendor)) {
    return {
      kind: "rows",
      slots: entries.slice(0, 1).map((e) => lineSlot(e)),
      allLines: entries.map((e) => e.line),
    };
  }
  const shortLines = entries.filter((e) => e.period !== "weekly");
  const weeklyLines = entries.filter((e) => e.period === "weekly");
  const primaryShort = shortLines[0];
  const primaryWeekly = weeklyLines[0];
  const s0 = specs[0];
  const s1 = specs[1];
  if (!s0 || !s1) return { kind: "rows", slots: [], allLines: entries.map((e) => e.line) };
  let slot0: AccountQuotaSlot = placeholderSlot(s0);
  let slot1: AccountQuotaSlot = placeholderSlot(s1);
  if (primaryShort) {
    slot0 = lineSlot(primaryShort);
    const second = primaryWeekly ?? shortLines[1];
    if (second) slot1 = lineSlot(second);
  } else if (primaryWeekly) {
    slot1 = lineSlot(primaryWeekly);
  }
  return { kind: "rows", slots: [slot0, slot1], allLines: entries.map((e) => e.line) };
}

export function showQuotaSyncingPlaceholder(
  account: MachineAccountEntry,
  supportsQuota = true,
  now: number = Date.now(),
): boolean {
  if (!supportsQuota) return false;
  return accountQuotaBodyModel(account, supportsQuota, now).kind === "syncing";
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
  | { kind: "needs-web-quota" }
  | { kind: "empty" };

export function doubaoEmptyModelsReason(
  hosts: readonly CairnMachine[],
  now: number = Date.now(),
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
  for (const { slot } of connected) {
    for (const account of slot.accounts) {
      const quota = accountQuotaBodyModel(account, true, now, "doubao");
      if (quota.kind === "notice" && quota.noticeKind === "webAuth") {
        return { kind: "needs-web-quota" };
      }
    }
  }
  return { kind: "empty" };
}
