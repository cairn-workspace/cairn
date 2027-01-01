import { currentPlatformOs } from "./platform/index";
import { OWN_BROWSER_EXTENSION_URL } from "../../../../packages/shared/src/protocol/own-browser";
import type { CairnMachine, ComputerRecord } from "../api/types";
import { t } from "../i18n";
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

export interface BrowserCapabilitySummary {
  readonly ownChromeReady: boolean;
  readonly activeAppBrowsers: number;
  readonly extensionUrl: string;
}

export function describeBrowserCapability(opts: {
  machines: readonly CairnMachine[];
  computers: readonly ComputerRecord[];
  selfMachineId?: string | null;
}): BrowserCapabilitySummary {
  const self = opts.machines.find((m) => isSelfMachine(m, opts.selfMachineId));
  const ownChromeReady = Boolean(
    self?.capabilities?.ownBrowser === true ||
      opts.machines.some((m) => m.online && m.capabilities?.ownBrowser === true),
  );
  const activeAppBrowsers = appBrowsers(opts.computers).length;
  return {
    ownChromeReady,
    activeAppBrowsers,
    extensionUrl: OWN_BROWSER_EXTENSION_URL,
  };
}
