import { OWN_BROWSER_EXTENSION_URL, type OwnBrowserStatus } from "../../../../packages/shared/src/protocol/own-browser";
import type { CairnMachine, ComputerRecord } from "../api/types";
import { appBrowsers, isSelfMachine, orderMachines } from "./machine-surfaces";
import { isMobileDevice } from "./mobile-device";

const MOBILE_HINTS = ["iphone", "ipad", "ios", "android", "simulator", "emulator", "mobile"];

export function isMobileOrSimulatorMachine(
  machine: Pick<CairnMachine, "name" | "hostname" | "kind" | "capabilities">,
): boolean {
  const text = [
    machine.kind,
    machine.capabilities?.osPlatform,
    machine.capabilities?.computerName,
    machine.name,
    machine.hostname,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return MOBILE_HINTS.some((hint) => text.includes(hint));
}

export function eligibleBrowserMachines(machines: readonly CairnMachine[]): CairnMachine[] {
  return orderMachines(machines).filter(
    (m) => Boolean(m.online) && !isMobileDevice(m) && !isMobileOrSimulatorMachine(m),
  );
}

export function deviceEntryIconName(
  machine: Pick<CairnMachine, "name" | "hostname" | "kind" | "capabilities">,
): "monitor" | "smartphone" {
  return isMobileOrSimulatorMachine(machine) ? "smartphone" : "monitor";
}

export function machineOwnBrowserStatus(machine: CairnMachine): OwnBrowserStatus {
  if (!machine.online) return { state: "disconnected" };
  const reported = machine.capabilities?.ownBrowserStatus;
  if (reported) return reported;
  if (machine.capabilities?.ownBrowser === true) return { state: "connected" };
  return { state: "unknown" };
}

export interface BrowserCapabilitySummary {
  readonly ownChromeReady: boolean;
  readonly connectedCount: number;
  readonly desktopCount: number;
  readonly activeAppBrowsers: number;
  readonly extensionUrl: string;
}

export function describeBrowserCapability(opts: {
  machines: readonly CairnMachine[];
  computers: readonly ComputerRecord[];
  selfMachineId?: string | null;
}): BrowserCapabilitySummary {
  const desktopMachines = orderMachines(opts.machines).filter(
    (m) => !isMobileDevice(m) && !isMobileOrSimulatorMachine(m),
  );
  const connectedCount = desktopMachines.filter(
    (m) => machineOwnBrowserStatus(m).state === "connected",
  ).length;
  const self = opts.machines.find((m) => isSelfMachine(m, opts.selfMachineId));
  const ownChromeReady = Boolean(
    (self && machineOwnBrowserStatus(self).state === "connected") ||
      connectedCount > 0,
  );
  const activeAppBrowsers = appBrowsers(opts.computers).length;
  return {
    ownChromeReady,
    connectedCount,
    desktopCount: desktopMachines.length,
    activeAppBrowsers,
    extensionUrl: OWN_BROWSER_EXTENSION_URL,
  };
}
