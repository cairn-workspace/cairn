import type { CairnMachine } from "../api/types";
import { t } from "../i18n";
import { deviceName } from "./format";
import { deviceKind } from "./system-icons";

export type MobileOs = "ios" | "android";
export type MobileControlHolder = "human" | "agent";
export type MobileToolbarAction = "home" | "back" | "screenshot";

export interface MobileDeviceTarget {
  id: string;
  name: string;
  os: MobileOs;
  osVersion?: string;
  isSimulator: boolean;
  online: boolean;
  frameUri?: string | null;
}

const MOBILE_KINDS = new Set(["mobile", "phone", "ios", "android", "simulator", "emulator"]);
const SIMULATOR_KINDS = new Set(["simulator", "emulator"]);
const MOBILE_OS_PLATFORMS = new Set(["ios", "android"]);
const ANDROID_NAME_PATTERN = /\b(?:android|pixel|galaxy|xiaomi|oneplus|emulator|avd)\b/i;
const SIMULATOR_NAME_PATTERN = /\b(?:simulator|emulator)\b/i;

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

export function detectMobileOs(machine: CairnMachine): MobileOs {
  const kind = (machine.kind ?? "").trim().toLowerCase();
  const osPlatform = (machine.capabilities?.osPlatform ?? "").trim().toLowerCase();
  if (osPlatform === "android" || kind === "android" || kind === "emulator") return "android";
  if (osPlatform === "ios" || kind === "ios") return "ios";
  return ANDROID_NAME_PATTERN.test(machineIdentityText(machine)) ? "android" : "ios";
}

export function isSimulatorMachine(machine: CairnMachine): boolean {
  const kind = (machine.kind ?? "").trim().toLowerCase();
  if (SIMULATOR_KINDS.has(kind)) return true;
  if (machine.capabilities?.isSimulator === true) return true;
  return SIMULATOR_NAME_PATTERN.test(machineIdentityText(machine));
}

export function toMobileDeviceTarget(machine: CairnMachine): MobileDeviceTarget {
  const rawFrame = machine.capabilities?.mobileFrameUri;
  const osVersion =
    typeof machine.capabilities?.osDistribution === "string" && machine.capabilities.osDistribution.trim().length > 0
      ? machine.capabilities.osDistribution.trim()
      : undefined;
  return {
    id: machine.id,
    name: deviceName(machine),
    os: detectMobileOs(machine),
    osVersion,
    isSimulator: isSimulatorMachine(machine),
    online: Boolean(machine.online),
    frameUri: typeof rawFrame === "string" && rawFrame.trim().length > 0 ? rawFrame.trim() : null,
  };
}

export function mobileOsDisplayLabel(device: Pick<MobileDeviceTarget, "os" | "osVersion">): string {
  if (device.osVersion) return device.osVersion;
  return device.os === "ios" ? t("mobile.os.ios") : t("mobile.os.android");
}

export function mobileDeviceMetaLine(device: Pick<MobileDeviceTarget, "os" | "osVersion" | "isSimulator" | "online">): string {
  const osLabel = mobileOsDisplayLabel(device);
  const formLabel = device.isSimulator ? t("mobile.form.simulator") : t("mobile.form.device");
  if (!device.online) return `${osLabel} · ${t("mobile.state.offline")}`;
  return `${osLabel} · ${formLabel}`;
}
