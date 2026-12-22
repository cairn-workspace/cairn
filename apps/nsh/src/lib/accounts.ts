import {
  ACCOUNT_VENDOR_NAMES,
  type AccountVendor,
  accountVendorReportsQuota,
  idOfAccountIdIdentity,
  isAccountVendor,
} from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry, MachineAccountWindow, MachineVendorAccounts } from "../api/types";
import { formatTimeShort } from "./format";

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

const STATE_TEXT: Record<string, string> = {
  limited: "额度用尽",
  expired: "登录已过期",
  "needs-sign-in": "需要重新登录",
  "signed-out": "需要重新登录",
};

export const accountTrouble = (account: MachineAccountEntry) => STATE_TEXT[account.state ?? ""] ?? null;

export interface QuotaLine {
  id: string;
  label: string;
  left: number;
  reset: string;
}

function periodOf(w: MachineAccountWindow) {
  const scope = w.scope?.name?.replace(/ models$/i, "").replace("Claude and GPT", "Claude / GPT");
  const period = w.durationMs === 604800000 ? "每周" : w.durationMs === 18000000 ? "5 小时" : (w.name ?? "额度");
  return scope ? `${scope} · ${period}` : period;
}

function resetOf(w: MachineAccountWindow) {
  const date = new Date(w.resetsAt ?? "");
  if (!Number.isFinite(date.getTime())) return "";
  return w.durationMs === 604800000 ? `${date.getMonth() + 1}/${date.getDate()}` : formatTimeShort(date.getTime());
}

export function quotaLines(account: MachineAccountEntry): QuotaLine[] {
  return (account.usage?.windows ?? []).flatMap((w, i) =>
    typeof w.usedPercent === "number"
      ? [
          {
            id: w.id ?? w.name ?? String(i),
            label: periodOf(w),
            left: Math.max(0, Math.min(100, Math.round(100 - w.usedPercent))),
            reset: resetOf(w),
          },
        ]
      : [],
  );
}
