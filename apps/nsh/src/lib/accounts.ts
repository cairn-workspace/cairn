import { accountIdentityKey, isAccountVendor } from "../../../../packages/shared/src/records/runner-accounts";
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

export const accountTitle = (account: MachineAccountEntry) => account.identity ?? account.label ?? account.id;

const signInKey = (account: MachineAccountEntry) =>
  `${accountIdentityKey({ id: account.id, identity: account.identity, label: account.label ?? "" })} ${account.plan ?? ""}`;

export function repeatsEarlierAccount(accounts: readonly MachineAccountEntry[], account: MachineAccountEntry): boolean {
  const first = accounts.find((a) => signInKey(a) === signInKey(account));
  return first !== undefined && first.id !== account.id;
}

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
