import type { CairnMachine } from "../api/types";
import { deviceKind } from "./system-icons";

const MOBILE_KINDS = new Set(["mobile", "phone", "ios", "android", "simulator", "emulator"]);
const MOBILE_OS_PLATFORMS = new Set(["ios", "android"]);

function machineIdentityText(machine: CairnMachine): string {
  return [
    machine.capabilities?.computerName,
    machine.name,
    machine.hostname,
    machine.capabilities?.osDistribution,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
}

export function isMobileDevice(machine: CairnMachine): boolean {
  const kind = (machine.kind ?? "").trim().toLowerCase();
  if (MOBILE_KINDS.has(kind)) return true;
  const osPlatform = (machine.capabilities?.osPlatform ?? "").trim().toLowerCase();
  if (MOBILE_OS_PLATFORMS.has(osPlatform)) return true;
  const detected = deviceKind(machineIdentityText(machine), osPlatform || undefined, machine.capabilities?.osDistribution);
  return detected === "iphone" || detected === "ipad" || detected === "android";
}

