import {
  MANAGED_UPDATE_RUNTIMES,
  normalizeManagedUpdateRuntime,
} from "../../../../packages/shared/src/models/model-source";
import type { CairnBootstrap, CairnMachine, InstallProgress } from "../api/types";
import { deviceName, providerName } from "./format";

export interface PendingRuntimeUpdate {
  readonly key: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly runtime: string;
  readonly updateTarget: string;
  readonly label: string;
  readonly installedVersion: string | null;
  readonly availableVersion: string;
  readonly phase: "idle" | "updating" | "failed";
  readonly progress: InstallProgress | null;
}

export interface ActiveRuntimeUpdate {
  readonly key: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly runtime: string;
  readonly label: string;
  readonly progress: InstallProgress;
}

export function runtimeInstallShare(progress: InstallProgress): number {
  const within =
    progress.unit === "percent"
      ? (progress.completed ?? 0) / 100
      : progress.total
        ? (progress.completed ?? 0) / progress.total
        : 0;
  const stage = progress.phase === "completed" ? 1 : Math.min(1, Math.max(0, within));
  return Math.min(1, (progress.stageIndex + stage) / Math.max(1, progress.totalStages));
}

function canonicalRuntime(runtime: string): string {
  return runtime === "claude-code" ? "claude" : runtime;
}

function managedTargetFor(runtime: string): string | null {
  const canonical = canonicalRuntime(runtime);
  for (const target of MANAGED_UPDATE_RUNTIMES) {
    if (normalizeManagedUpdateRuntime(target) === canonical) return target;
  }
  return null;
}

function isActiveProgress(progress: InstallProgress | null | undefined): progress is InstallProgress {
  return Boolean(progress && progress.phase !== "completed" && progress.phase !== "failed");
}

function cleanVersion(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isUpdateAvailable(installed: string | null, available: string | null): available is string {
  if (!available) return false;
  return installed === null || available !== installed;
}

/**
 * Collects all runtimes with an available newer version across all online machines.
 * Deliberately includes every installed runtime without filtering by "used" or "current project".
 */
export function collectPendingRuntimeUpdates(
  boot: { readonly machines?: readonly CairnMachine[]; readonly modelSources?: CairnBootstrap["modelSources"] } | null | undefined,
): PendingRuntimeUpdate[] {
  if (!boot) return [];
  const machines = boot.machines ?? [];
  const byId = new Map(machines.map((m) => [m.id, m]));
  const items = new Map<string, PendingRuntimeUpdate>();

  const upsert = (input: {
    machine: CairnMachine;
    runtime: string;
    installedVersion: string | null;
    availableVersion: string | null;
    phase?: "idle" | "updating" | "failed";
    progress?: InstallProgress | null;
  }) => {
    if (!input.machine.online) return;
    const updateTarget = managedTargetFor(input.runtime);
    if (!updateTarget) return;
    if (!isUpdateAvailable(input.installedVersion, input.availableVersion)) return;
    const runtime = canonicalRuntime(input.runtime);
    const key = `${input.machine.id}:${runtime}`;
    const existing = items.get(key);
    const progress = input.progress ?? existing?.progress ?? null;
    const phase =
      isActiveProgress(progress)
        ? "updating"
        : (input.phase ?? existing?.phase ?? "idle");
    items.set(key, {
      key,
      machineId: input.machine.id,
      machineName: deviceName(input.machine),
      runtime,
      updateTarget,
      label: providerName(runtime),
      installedVersion: input.installedVersion ?? existing?.installedVersion ?? null,
      availableVersion: input.availableVersion,
      phase,
      progress,
    });
  };

  for (const source of boot.modelSources?.sources ?? []) {
    const machineId = source.machineId;
    const rawRuntime = source.runtime;
    if (!machineId || !rawRuntime) continue;
    const machine = byId.get(machineId);
    if (!machine) continue;
    const installedVersion = cleanVersion(source.runtimeUpdate?.installedVersion ?? source.version);
    const availableVersion = cleanVersion(source.runtimeUpdate?.availableVersion);
    if (!availableVersion) continue;
    const entry = (machine.capabilities?.runtimes ?? []).find(
      (r) => canonicalRuntime(r.runtime) === canonicalRuntime(rawRuntime),
    );
    upsert({
      machine,
      runtime: rawRuntime,
      installedVersion: installedVersion ?? cleanVersion(entry?.version),
      availableVersion,
      phase: source.runtimeUpdate?.phase,
      progress: entry?.progress ?? null,
    });
  }

  for (const machine of machines) {
    if (!machine.online) continue;
    for (const entry of machine.capabilities?.runtimes ?? []) {
      const availableVersion = cleanVersion(entry.availableVersion);
      if (!availableVersion) continue;
      upsert({
        machine,
        runtime: entry.runtime,
        installedVersion: cleanVersion(entry.version),
        availableVersion,
        progress: entry.progress ?? null,
      });
    }
    const devinUpdate = (
      machine.capabilities?.devin as
        | { update?: { installedVersion?: string | null; availableVersion?: string | null; phase?: "idle" | "updating" | "failed" } }
        | undefined
    )?.update;
    const devinAvailable = cleanVersion(devinUpdate?.availableVersion);
    if (devinAvailable) {
      const entry = (machine.capabilities?.runtimes ?? []).find((r) => r.runtime === "devin");
      upsert({
        machine,
        runtime: "devin",
        installedVersion: cleanVersion(devinUpdate?.installedVersion ?? entry?.version),
        availableVersion: devinAvailable,
        phase: devinUpdate?.phase,
        progress: entry?.progress ?? null,
      });
    }
  }

  return [...items.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function collectActiveRuntimeUpdates(
  machines: readonly CairnMachine[] | undefined,
): ActiveRuntimeUpdate[] {
  if (!machines) return [];
  const active: ActiveRuntimeUpdate[] = [];
  for (const machine of machines) {
    for (const entry of machine.capabilities?.runtimes ?? []) {
      if (!isActiveProgress(entry.progress)) continue;
      const runtime = canonicalRuntime(entry.runtime);
      active.push({
        key: `${machine.id}:${runtime}`,
        machineId: machine.id,
        machineName: deviceName(machine),
        runtime,
        label: providerName(runtime),
        progress: entry.progress,
      });
    }
  }
  return active.sort((a, b) => a.key.localeCompare(b.key));
}

export function runtimeUpdateSummaryProgress(
  active: readonly ActiveRuntimeUpdate[],
): number | null {
  if (active.length === 0) return null;
  const total = active.reduce((sum, item) => sum + runtimeInstallShare(item.progress), 0);
  return Math.max(0, Math.min(1, total / active.length));
}

export function pendingUpdatesFingerprint(items: readonly PendingRuntimeUpdate[]): string {
  return items
    .map((item) => `${item.key}@${item.availableVersion}`)
    .sort()
    .join("|");
}
