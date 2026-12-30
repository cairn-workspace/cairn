import { quotaWindowMetersModel } from "../../../../packages/shared/src/models/account-quota-scope";
import type { QuotaHealth } from "../../../../packages/shared/src/models/model-profiles";
import { isAccountVendor } from "../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine, MachineAccountEntry, MachineAccountWindow } from "../api/types";

const FIVE_HOUR_MS = 18_000_000;
const SEVEN_DAY_MS = 604_800_000;

function remainingPercentOfWindow(w: MachineAccountWindow, now: number): number | null {
  if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return null;
  const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
  if (Number.isFinite(resetMs) && resetMs <= now) return 100;
  return Math.round(Math.max(0, Math.min(100, 100 - w.usedPercent)));
}

function isFiveHourWindow(w: MachineAccountWindow): boolean {
  if (w.durationMs === FIVE_HOUR_MS) return true;
  const tag = `${w.id ?? ""} ${w.name ?? ""}`.toLowerCase();
  return tag.includes("5h");
}

function isWeeklyWindow(w: MachineAccountWindow): boolean {
  if (w.durationMs === SEVEN_DAY_MS) return true;
  const tag = `${w.id ?? ""} ${w.name ?? ""}`.toLowerCase();
  return tag.includes("week") || tag.includes("7d");
}

function formatWindowsSummary(windows: readonly MachineAccountWindow[], now: number): string | null {
  let fiveHour: number | null = null;
  let weekly: number | null = null;
  let fallback: number | null = null;
  for (const w of windows) {
    const left = remainingPercentOfWindow(w, now);
    if (left === null) continue;
    if (isFiveHourWindow(w)) {
      fiveHour = fiveHour === null ? left : Math.min(fiveHour, left);
    } else if (isWeeklyWindow(w)) {
      weekly = weekly === null ? left : Math.min(weekly, left);
    } else {
      fallback = fallback === null ? left : Math.min(fallback, left);
    }
  }
  const parts: string[] = [];
  if (fiveHour !== null) parts.push(`5h ${fiveHour}%`);
  if (weekly !== null) parts.push(`7d ${weekly}%`);
  if (parts.length > 0) return parts.join(" · ");
  return fallback !== null ? `${fallback}%` : null;
}

export function eligibleSpareAccounts(
  accounts: readonly MachineAccountEntry[],
  _now: number = Date.now(),
): MachineAccountEntry[] {
  return accounts.filter((account) => account.state === "signed-in");
}

export function accountRemainingSummary(
  account: MachineAccountEntry,
  now: number = Date.now(),
): string | null {
  const windows = account.usage?.windows;
  if (!windows || windows.length === 0) return null;
  return formatWindowsSummary(windows, now);
}

function resolveVendor(provider: string): string | null {
  if (isAccountVendor(provider)) return provider;
  if (provider === "anthropic") return "claude";
  if (provider === "openai") return "codex";
  return null;
}

export function modelQuotaBadgeText(
  provider: string,
  modelId: string,
  machines: readonly CairnMachine[],
  serverHost: CairnMachine | null,
  now: number = Date.now(),
): string | null {
  const vendor = resolveVendor(provider);
  if (!vendor || !isAccountVendor(vendor)) return null;
  const hosts = serverHost ? [...machines, serverHost] : [...machines];
  const candidates: MachineAccountEntry[] = [];
  for (const host of hosts) {
    if (!host.online) continue;
    const slot = host.capabilities?.accounts?.[vendor];
    if (!slot || slot.accounts.length === 0) continue;
    const active = slot.activeAccountId
      ? slot.accounts.find((a) => a.id === slot.activeAccountId && a.state === "signed-in")
      : undefined;
    if (active?.usage?.windows?.length) {
      candidates.push(active);
      break;
    }
    const anyWithUsage = slot.accounts.find((a) => a.state === "signed-in" && (a.usage?.windows?.length ?? 0) > 0);
    if (anyWithUsage) {
      candidates.push(anyWithUsage);
      break;
    }
  }
  const account = candidates[0];
  if (!account?.usage?.windows?.length) return null;
  const matched = account.usage.windows.filter((w) => {
    const scope =
      w.scope?.kind === "account"
        ? ({ kind: "account" } as const)
        : (w.scope?.kind === "model" || w.scope?.kind === "models") && typeof w.scope.name === "string"
          ? ({ kind: w.scope.kind, name: w.scope.name } as const)
          : undefined;
    return quotaWindowMetersModel(vendor, { id: w.id, scope }, modelId);
  });
  if (matched.length === 0) return null;
  return formatWindowsSummary(matched, now);
}

function resolveHealthVendor(provider: string): string | null {
  const bare = provider.startsWith("acp:") ? provider.slice(4) : provider;
  return resolveVendor(bare);
}

export function modelQuotaHealth(
  provider: string,
  modelId: string,
  machines: readonly CairnMachine[],
  serverHost: CairnMachine | null,
  now: number = Date.now(),
): QuotaHealth {
  const vendor = resolveHealthVendor(provider);
  if (!vendor || !isAccountVendor(vendor)) return "unknown";
  const hosts = serverHost ? [...machines, serverHost] : [...machines];
  let account: MachineAccountEntry | undefined;
  for (const host of hosts) {
    if (!host.online) continue;
    const slot = host.capabilities?.accounts?.[vendor];
    if (!slot || slot.accounts.length === 0) continue;
    const active = slot.activeAccountId
      ? slot.accounts.find((a) => a.id === slot.activeAccountId && a.state === "signed-in")
      : undefined;
    if (active?.usage?.windows?.length) {
      account = active;
      break;
    }
    const anyWithUsage = slot.accounts.find((a) => a.state === "signed-in" && (a.usage?.windows?.length ?? 0) > 0);
    if (anyWithUsage) {
      account = anyWithUsage;
      break;
    }
  }
  if (!account?.usage?.windows?.length) return "unknown";
  const matched = account.usage.windows.filter((w) => {
    const scope =
      w.scope?.kind === "account"
        ? ({ kind: "account" } as const)
        : (w.scope?.kind === "model" || w.scope?.kind === "models") && typeof w.scope.name === "string"
          ? ({ kind: w.scope.kind, name: w.scope.name } as const)
          : undefined;
    return quotaWindowMetersModel(vendor, { id: w.id, scope }, modelId);
  });
  if (matched.length === 0) return "unknown";
  let minLeft: number | null = null;
  for (const w of matched) {
    const left = remainingPercentOfWindow(w, now);
    if (left === null) continue;
    minLeft = minLeft === null ? left : Math.min(minLeft, left);
  }
  if (minLeft === null) return "unknown";
  if (minLeft <= 5) return "exhausted";
  if (minLeft <= 15) return "low";
  return "ok";
}
