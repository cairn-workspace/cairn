import { ACCOUNT_VENDORS, PROVIDER_SOLD_BY } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry, ProviderModelGroup } from "../api/types";
import { t } from "../i18n";
import {
  accountDisplay,
  accountsOnHosts,
  accountVendorOf,
  cachedQuotaWindowsAllExpired,
  quotaLines,
  sourceOfVendor,
} from "./accounts";
import { deviceName, formatQuotaPercent, nbUnit, providerName } from "./format";
import { linuxDistroLabel } from "./system-icons";

export type TrayStatusTone = "running" | "waiting" | "error" | "neutral";

export interface TrayProviderItem {
  key: string;
  label: string;
  vendor: string | null;
  tone: TrayStatusTone;
  statusText: string;
  modelCount: number;
}

export interface TrayMachineItem {
  id: string;
  machine: CairnMachine;
  name: string;
  specText: string;
  isSelf: boolean;
  isDefault: boolean;
  tone: TrayStatusTone;
  statusText: string;
}

export interface TrayAccountItem {
  key: string;
  vendor: string;
  hostId: string;
  hostLabel: string;
  title: string;
  tone: TrayStatusTone;
  statusText: string;
}

export interface TrayStatusModel {
  providers: TrayProviderItem[];
  machines: TrayMachineItem[];
  onlineMachineCount: number;
  accounts: TrayAccountItem[];
  selfMachine: CairnMachine | null;
}


const WEEKLY_DURATION_MS = 604_800_000;

function antigravityWeeklyLeft(account: MachineAccountEntry, now: number): number | null {
  const values = (account.usage?.windows ?? []).flatMap((w) => {
    if (typeof w.usedPercent !== "number") return [];
    if (w.durationMs !== WEEKLY_DURATION_MS && !(w.id ?? "").toLowerCase().includes("weekly")) return [];
    if (w.resetsAt) {
      const ms = new Date(w.resetsAt).getTime();
      if (Number.isFinite(ms) && ms > 0 && ms <= now) return [];
    }
    const used = w.usedPercent;
    return [Math.max(0, Math.min(100, Math.round((100 - used) * 10) / 10))];
  });
  return values.length === 0 ? null : Math.min(...values);
}

function accountStatusOf(account: MachineAccountEntry, vendor: string, now: number): { tone: TrayStatusTone; statusText: string } {
  const state = account.state ?? "signed-in";
  if (vendor === "antigravity") {
    if (cachedQuotaWindowsAllExpired(account, now)) {
      return { tone: "neutral", statusText: t("trayStatus.syncing") };
    }
    if (state === "limited") return { tone: "waiting", statusText: t("trayStatus.limited") };
    const weeklyLeft = antigravityWeeklyLeft(account, now);
    if (weeklyLeft !== null) {
      if (weeklyLeft <= 0) return { tone: "waiting", statusText: t("trayStatus.limited") };
      return {
        tone: weeklyLeft < 15 ? "waiting" : "running",
        statusText: t("trayStatus.weeklyLeft", { pct: formatQuotaPercent(weeklyLeft) }),
      };
    }
  }
  if (state === "limited") return { tone: "waiting", statusText: t("trayStatus.limited") };
  if (state === "expired" || state === "logged-out" || state === "needs-sign-in" || state === "signed-out") {
    return { tone: "error", statusText: t("trayStatus.needsSignIn") };
  }
  if (state === "error") return { tone: "error", statusText: t("trayStatus.error") };
  const lines = quotaLines(account, now);
  if (lines.length > 0) {
    const minLeft = Math.min(...lines.map((l) => l.left));
    return { tone: minLeft < 15 ? "waiting" : "running", statusText: t("trayStatus.leftPct", { pct: formatQuotaPercent(minLeft) }) };
  }
  return { tone: "running", statusText: t("trayStatus.ok") };
}

function machineSpecText(machine: CairnMachine): string {
  const cap = machine.capabilities;
  const hw = cap?.hardware;
  const parts = [
    hw?.cpuCores ? t("trayStatus.cpuCores", { cores: hw.cpuCores }) : "",
    hw?.memoryTotalMb ? nbUnit(Math.max(1, Math.round(hw.memoryTotalMb / 1024)), "GB") : "",
    hw?.diskFreeMb !== undefined ? t("trayStatus.diskFree", { gb: Number((hw.diskFreeMb / 1024).toFixed(0)) }) : "",
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(" · ");
  if (cap?.osPlatform === "darwin") return "macOS";
  if (cap?.osPlatform === "linux") return linuxDistroLabel(cap?.osDistribution);
  if (cap?.osPlatform === "windows") return "Windows";
  return "";
}

function machineStatusOf(machine: CairnMachine): { tone: TrayStatusTone; statusText: string } {
  if (!machine.online) {
    return machine.starting ? { tone: "waiting", statusText: t("trayStatus.starting") } : { tone: "neutral", statusText: t("trayStatus.offline") };
  }
  if (machine.acceptsAutoDispatch === false) return { tone: "waiting", statusText: t("trayStatus.pausedDispatch") };
  const count = machine.running?.length ?? 0;
  if (count > 0) return { tone: "running", statusText: t("trayStatus.runningCount", { count }) };
  return { tone: "running", statusText: t("trayStatus.idle") };
}

export function buildTrayStatus(input: {
  catalog: readonly ProviderModelGroup[];
  machines: readonly CairnMachine[];
  hosts: readonly CairnMachine[];
  selfMachineId: string | null;
  defaultMachineId?: string | null;
  serverHostId?: string;
}): TrayStatusModel {
  const serverHostId = input.serverHostId ?? "server";
  const hostLabelOf = (host: CairnMachine) => (host.id === serverHostId ? t("trayStatus.cairnServer") : deviceName(host));

  const accounts: TrayAccountItem[] = [];
  const accountsByVendor = new Map<string, MachineAccountEntry[]>();
  for (const vendor of ACCOUNT_VENDORS) {
    const perHost = accountsOnHosts(input.hosts, vendor);
    for (const entry of perHost) {
      for (const acc of entry.slot.accounts) {
        const list = accountsByVendor.get(vendor) ?? [];
        list.push(acc);
        accountsByVendor.set(vendor, list);
        const info = accountDisplay(acc, vendor);
        const status = accountStatusOf(acc, vendor, Date.now());
        accounts.push({
          key: `${vendor}:${entry.host.id}:${acc.id}`,
          vendor,
          hostId: entry.host.id,
          hostLabel: hostLabelOf(entry.host),
          title: info.primary,
          tone: status.tone,
          statusText: status.statusText,
        });
      }
    }
  }

  const providerMap = new Map<string, { key: string; label: string; vendor: string | null; runnable: boolean; modelCount: number }>();
  const ensure = (key: string, label: string, runnable: boolean) => {
    const existing = providerMap.get(key);
    if (existing) {
      existing.runnable = existing.runnable || runnable;
      return existing;
    }
    const created = { key, label, vendor: accountVendorOf(key), runnable, modelCount: 0 };
    providerMap.set(key, created);
    return created;
  };
  for (const group of input.catalog) {
    if (group.key === "favorites" || group.key === "auto") continue;
    const rawKey = group.key;
    const key = PROVIDER_SOLD_BY[rawKey] ?? rawKey;
    const label = key === rawKey ? providerName(rawKey, group.label) : providerName(key);
    const runnable = group.runnable !== false && group.models.length > 0;
    const vendor = accountVendorOf(key);
    const hasAccounts = vendor ? (accountsByVendor.get(vendor)?.length ?? 0) > 0 : false;
    if (!runnable && !hasAccounts && group.models.length === 0) continue;
    const item = ensure(key, label, runnable);
    if (group.runnable !== false) item.modelCount += group.models.length;
  }
  for (const vendor of ACCOUNT_VENDORS) {
    if ((accountsByVendor.get(vendor)?.length ?? 0) === 0) continue;
    if (![...providerMap.values()].some((p) => p.vendor === vendor)) {
      ensure(sourceOfVendor(vendor), providerName(vendor), true);
    }
  }
  const providers: TrayProviderItem[] = [...providerMap.values()]
    .filter((p) => p.vendor === null || (accountsByVendor.get(p.vendor)?.length ?? 0) === 0)
    .map((p) => {
      if (!p.runnable) {
        return { key: p.key, label: p.label, vendor: p.vendor, tone: "neutral", statusText: t("trayStatus.unavailable"), modelCount: 0 };
      }
      return {
        key: p.key,
        label: p.label,
        vendor: p.vendor,
        tone: p.modelCount > 0 ? "running" : "neutral",
        statusText: p.modelCount > 0 ? t("trayStatus.modelCount", { count: p.modelCount }) : t("trayStatus.unavailable"),
        modelCount: p.modelCount,
      };
    });
  providers.sort((a, b) => Number(b.tone === "running") - Number(a.tone === "running"));

  const selfMachine =
    input.machines.find((m) => m.id === input.selfMachineId) ??
    input.machines.find((m) => m.id === input.defaultMachineId) ??
    input.machines.find((m) => m.kind === "local") ??
    input.machines[0] ??
    null;

  const machines: TrayMachineItem[] = input.machines
    .map((m) => {
      const status = machineStatusOf(m);
      return {
        id: m.id,
        machine: m,
        name: deviceName(m),
        specText: machineSpecText(m),
        isSelf: m.id === selfMachine?.id,
        isDefault: m.id === input.defaultMachineId,
        tone: status.tone,
        statusText: status.statusText,
      };
    })
    .sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (Boolean(a.machine.online) !== Boolean(b.machine.online)) return a.machine.online ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  return {
    providers,
    machines,
    onlineMachineCount: machines.filter((m) => m.machine.online).length,
    accounts,
    selfMachine,
  };
}
