import { signal } from "nsh";
import { ensureMachineBrowser } from "../../api/cairn-client";
import type { ComputerRecord } from "../../api/types";
import { t } from "../../i18n";
import { showToast } from "../../lib/toast";
import { launchComputerScreen } from "./panels";
import { bootstrapData, computers, errorText, hostConfig } from "./state";

export const browserLaunchingMachineIds = signal<ReadonlySet<string>>(new Set());

function markLaunching(machineId: string, active: boolean) {
  browserLaunchingMachineIds.update((prev) => {
    const next = new Set(prev);
    if (active) next.add(machineId);
    else next.delete(machineId);
    return next;
  });
}

function upsertComputer(record: ComputerRecord) {
  computers.update((prev) => {
    const idx = prev.findIndex((c) => c.id === record.id);
    if (idx >= 0) {
      const copy = [...prev];
      copy[idx] = record;
      return copy;
    }
    return [...prev, record];
  });
}

export async function ensureBrowserForMachine(machineId: string): Promise<ComputerRecord> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) throw new Error(t("rightPanel.notConnected"));
  markLaunching(machineId, true);
  try {
    const { computer } = await ensureMachineBrowser(host, teamId, machineId);
    upsertComputer(computer);
    return computer;
  } finally {
    markLaunching(machineId, false);
  }
}

export async function openMachineBrowser(
  machine: { id: string; name: string },
  existingComputerId?: string,
): Promise<void> {
  const title = t("rightPanel.browserTitle", { name: machine.name });
  if (existingComputerId) {
    launchComputerScreen(existingComputerId, title);
    return;
  }
  try {
    const record = await ensureBrowserForMachine(machine.id);
    launchComputerScreen(record.id, title);
  } catch (err) {
    showToast(`${t("rightPanel.browserStartError")}: ${errorText(err)}`);
  }
}
