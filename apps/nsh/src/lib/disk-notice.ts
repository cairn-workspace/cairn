import type { CairnMachine } from "../api/types";
import { t } from "../i18n";
import { NBSP } from "../ui/typography-tokens";

const GB = 1024;
const LOW_FREE_MB = 50 * GB;
const LOW_USED_RATIO = 0.9;
const URGENT_FREE_MB = 10 * GB;
export const DISK_STOPS_TASKS_MB = 5 * GB;

export interface DiskNotice {
  machine: CairnMachine;
  level: "low" | "critical";
  usedPercent: number;
  title: string;
}

export function diskNotice(machines: readonly CairnMachine[]): DiskNotice | null {
  const notices = machines.flatMap((machine): (DiskNotice & { freeMb: number })[] => {
    const disk = machine.capabilities?.workspaceDisk;
    const totalMb = disk?.location?.totalMb;
    if (!machine.online || !disk || !totalMb) return [];
    const used = 1 - disk.freeMb / totalMb;
    const critical = disk.freeMb < URGENT_FREE_MB;
    if (!critical && (used < LOW_USED_RATIO || disk.freeMb >= LOW_FREE_MB)) return [];
    const free = disk.freeMb < GB ? t("diskNotice.under1Gb") : `${Math.floor(disk.freeMb / GB)}${NBSP}GB`;
    return [
      {
        machine,
        level: critical ? "critical" : "low",
        usedPercent: Math.min(100, Math.round(used * 100)),
        title: disk.freeMb < DISK_STOPS_TASKS_MB ? t("diskNotice.stopsTasks", { free }) : t("diskNotice.remaining", { free }),
        freeMb: disk.freeMb,
      },
    ];
  });
  const worst = notices.sort((a, b) => a.freeMb - b.freeMb)[0];
  if (!worst) return null;
  const { freeMb: _, ...notice } = worst;
  return notice;
}
