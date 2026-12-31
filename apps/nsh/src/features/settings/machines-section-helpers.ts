import { AlertDialog } from "nsh/base";
import type { CairnMachine } from "../../api/types";
import { t } from "../../i18n";
import { deviceName, nbUnit } from "../../lib/format";
import { linuxDistroLabel } from "../../lib/system-icons";
import { removeMachine } from "../../store/app-store";

export function machineSpecLine(machine: CairnMachine): string {
  const cap = machine.capabilities;
  const hardware = cap?.hardware;
  const os =
    cap?.osPlatform === "darwin"
      ? "macOS"
      : cap?.osPlatform === "linux"
        ? linuxDistroLabel(cap?.osDistribution)
        : cap?.osPlatform === "windows"
          ? "Windows"
          : cap?.osPlatform === "ios"
            ? "iOS"
            : cap?.osPlatform === "android"
              ? "Android"
              : cap?.osPlatform;
  return [
    os,
    cap?.arch,
    hardware?.cpuCores ? t("machinesSec.cpuCores", { cores: hardware.cpuCores }) : "",
    hardware?.memoryTotalMb ? nbUnit(Math.max(1, Math.round(hardware.memoryTotalMb / 1024)), "GB") : "",
    hardware?.diskFreeMb !== undefined ? t("machinesSec.diskFree", { gb: Number((hardware.diskFreeMb / 1024).toFixed(0)) }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export async function confirmRemoveMachine(machine: CairnMachine, onDone: () => void) {
  const name = deviceName(machine);
  const answer = await AlertDialog.show({
    title: t("machinesSec.removeTitle", { name }),
    description: t("machinesSec.removeDesc"),
    actions: [
      { id: "cancel", label: t("machinesSec.cancel"), role: "cancel" },
      { id: "remove", label: t("machinesSec.remove"), role: "destructive" },
    ],
  });
  if (answer.action === "remove") {
    const ok = await removeMachine(machine.id, name);
    if (ok) onDone();
  }
}

export function onlineNote(machines: readonly CairnMachine[]): string {
  const online = machines.filter((m) => m.online).length;
  return online === machines.length
    ? t("machinesSec.onlineAll", { online })
    : t("machinesSec.onlineMixed", { online, offline: machines.length - online });
}
