import type { CairnMachine, ComputerRecord } from "../api/types";
import { type I18nKey, t } from "../i18n";

export interface MachineSurface {
  id: "desktop" | "browser" | "terminal";
  label: string;
  icon: string;
  detail: string;
  computerId?: string;
  available: boolean;
}

export interface MachineSurfacesOptions {
  readonly selfMachineId?: string | null;
}

const DESKTOP_REASON_KEYS: Record<string, I18nKey> = {
  "unsupported-platform": "surfaces.reason.unsupported",
  "no-display": "surfaces.reason.noDisplay",
  "not-installed": "surfaces.reason.notInstalled",
  installing: "surfaces.reason.installing",
  "install-failed": "surfaces.reason.installFailed",
  "needs-permission": "surfaces.reason.needsPermission",
  "screen-sharing-off": "surfaces.reason.screenSharingOff",
};

const HEADLESS_REASONS = new Set(["no-display", "unsupported-platform"]);

export function isSelfMachine(machine: CairnMachine, selfMachineId?: string | null): boolean {
  return Boolean(selfMachineId) && machine.id === selfMachineId;
}

export function isHeadlessDesktop(machine: CairnMachine): boolean {
  const desktop = machine.capabilities?.desktop;
  return desktop != null && !desktop.ready && HEADLESS_REASONS.has(desktop.reason ?? "");
}

function desktopDetail(machine: CairnMachine): { available: boolean; detail: string } {
  const desktop = machine.capabilities?.desktop;
  if (!desktop) return { available: false, detail: t("surfaces.needsUpdate") };
  if (!desktop.ready) {
    const reasonKey = DESKTOP_REASON_KEYS[desktop.reason ?? ""];
    return { available: false, detail: reasonKey ? t(reasonKey) : t("surfaces.unavailable") };
  }
  return { available: true, detail: desktop.screenLocked ? t("surfaces.screenLocked") : t("surfaces.screenUnlocked") };
}

export function appBrowsers(computers: readonly ComputerRecord[]): ComputerRecord[] {
  return computers.filter((c) => c.kind === "browser" && c.state === "running");
}

export function browserToShow(computers: readonly ComputerRecord[], sessionId?: string | null): ComputerRecord | null {
  const open = appBrowsers(computers);
  const own = sessionId ? open.find((c) => c.scopeKey === `browser:worker-${sessionId}`) : undefined;
  return own ?? open.at(-1) ?? null;
}

export function browserForMachine(
  computers: readonly ComputerRecord[],
  machineId: string | null | undefined,
  sessionId?: string | null,
): ComputerRecord | null {
  if (!machineId) return null;
  const open = appBrowsers(computers).filter((c) => c.machine?.id === machineId);
  if (open.length === 0) return null;
  const own = sessionId ? open.find((c) => c.scopeKey === `browser:worker-${sessionId}`) : undefined;
  return own ?? open.at(-1) ?? null;
}

export function machineOsSummary(machine: CairnMachine): string {
  const os = machine.capabilities?.osPlatform?.toLowerCase() ?? "";
  const osLabel =
    os === "darwin" ? "macOS" : os === "linux" ? "Linux" : os === "win32" ? "Windows" : "";
  const running = machine.running?.length ?? 0;
  const state = !machine.online
    ? t("surfaces.offline")
    : running > 0
      ? t("surfaces.runningTasks", { count: running })
      : isHeadlessDesktop(machine)
        ? t("surfaces.headless")
        : t("surfaces.idle");
  return osLabel ? `${osLabel} · ${state}` : state;
}

export function machineSurfaces(
  machine: CairnMachine,
  computers: readonly ComputerRecord[],
  options?: MachineSurfacesOptions,
): MachineSurface[] {
  if (!machine.online) return [];
  const own = computers.filter((c) => c.machine?.id === machine.id);
  const surfaces: MachineSurface[] = [];
  const runningBrowser = own.find((c) => c.kind === "browser" && c.state === "running");
  const page = runningBrowser?.activity?.title?.trim() || runningBrowser?.activity?.url || "";
  surfaces.push({
    id: "browser",
    label: t("surfaces.browser"),
    icon: "globe",
    detail: page,
    computerId: runningBrowser?.id,
    available: true,
  });
  const hideDesktop =
    isSelfMachine(machine, options?.selfMachineId) || isHeadlessDesktop(machine);
  const desktop = own.find((c) => c.kind === "desktop");
  if (desktop && !hideDesktop) {
    surfaces.push({
      id: "desktop",
      label: t("surfaces.desktop"),
      icon: "monitor",
      computerId: desktop.id,
      ...desktopDetail(machine),
    });
  }
  surfaces.push({ id: "terminal", label: t("surfaces.terminal"), icon: "terminal", detail: "", available: true });
  return surfaces;
}

export function orderMachines(machines: readonly CairnMachine[]): CairnMachine[] {
  return [...machines].sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)));
}
