import { OWN_BROWSER_EXTENSION_URL } from "../../../../packages/shared/src/protocol/own-browser";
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

export interface BrowserCapabilitySummary {
  readonly ownChromeReady: boolean;
  readonly activeAppBrowsers: number;
  readonly extensionUrl: string;
}

export function isOwnBrowserReady(machine: Pick<CairnMachine, "capabilities">): boolean {
  return (
    machine.capabilities?.ownBrowser === true ||
    machine.capabilities?.ownBrowserStatus?.state === "connected"
  );
}

export type OwnChromeUiState =
  | "connected"
  | "pairing"
  | "paused"
  | "not-connected"
  | "unknown"
  | "offline";

export interface OwnChromeMachineState {
  readonly state: OwnChromeUiState;
  readonly daemonRunning: boolean;
  readonly daemonVersion?: string;
  readonly browserLabel?: string;
  readonly tabCount?: number;
  readonly pairingCode?: string;
  readonly reason?: string;
}

export function ownChromeMachineState(
  machine: Pick<CairnMachine, "online" | "capabilities">,
): OwnChromeMachineState {
  if (!machine.online) {
    return { state: "offline", daemonRunning: false };
  }
  const st = machine.capabilities?.ownBrowserStatus;
  if (st) {
    return {
      state: st.state,
      daemonRunning: st.daemonRunning,
      ...(st.daemonVersion !== undefined ? { daemonVersion: st.daemonVersion } : {}),
      ...(st.browserLabel !== undefined ? { browserLabel: st.browserLabel } : {}),
      ...(st.tabCount !== undefined ? { tabCount: st.tabCount } : {}),
      ...(st.pairingCode !== undefined ? { pairingCode: st.pairingCode } : {}),
      ...(st.reason !== undefined ? { reason: st.reason } : {}),
    };
  }
  if (machine.capabilities?.ownBrowser === true) {
    return { state: "connected", daemonRunning: true };
  }
  return { state: "unknown", daemonRunning: false };
}

export interface OwnChromeMachinesSummary {
  readonly machines: CairnMachine[];
  readonly connectedCount: number;
  readonly pairingCount: number;
  readonly pausedCount: number;
}

export function summarizeOwnChromeMachines(
  machines: readonly CairnMachine[],
): OwnChromeMachinesSummary {
  const desktopMachines = machines.filter((m) => !isMobileOrSimulatorMachine(m));
  let connectedCount = 0;
  let pairingCount = 0;
  let pausedCount = 0;
  for (const m of desktopMachines) {
    const state = ownChromeMachineState(m).state;
    if (state === "connected") connectedCount += 1;
    else if (state === "pairing") pairingCount += 1;
    else if (state === "paused") pausedCount += 1;
  }
  return { machines: desktopMachines, connectedCount, pairingCount, pausedCount };
}

export function describeBrowserCapability(opts: {
  machines: readonly CairnMachine[];
  computers: readonly ComputerRecord[];
  selfMachineId?: string | null;
}): BrowserCapabilitySummary {
  const self = opts.machines.find((m) => isSelfMachine(m, opts.selfMachineId));
  const ownChromeReady = Boolean(
    (self && isOwnBrowserReady(self)) ||
      opts.machines.some((m) => m.online && isOwnBrowserReady(m)),
  );
  const activeAppBrowsers = appBrowsers(opts.computers).length;
  return {
    ownChromeReady,
    activeAppBrowsers,
    extensionUrl: OWN_BROWSER_EXTENSION_URL,
  };
}
