import type { MacPermissionStatus } from "../api/auth-and-machines";

export interface MachineDesktopCapability {
  ready: boolean;
  reason?: string;
  detail?: string;
  nextStep?: string | null;
  install?: { auto: boolean; command?: string };
  screenLocked?: boolean;
}

export type CuaPlatformMode = "macos" | "windows" | "linux";

export interface CuaDriverState {
  platformMode: CuaPlatformMode;
  showMacTccRows: boolean;
  checked: boolean;
  installed: boolean;
  ready: boolean;
  installing: boolean;
  canInstall: boolean;
  installCommand: string | null;
  detail: string | null;
}

const DEFAULT_WINDOWS_INSTALL_COMMAND = "irm https://cua.ai/driver/install.ps1 | iex";

export function resolveCuaDriverState(input: {
  os: string;
  machinePlatform?: string | null;
  macPerms: MacPermissionStatus;
  desktop?: MachineDesktopCapability | null;
}): CuaDriverState {
  const machineOs = input.machinePlatform?.toLowerCase() ?? "";
  const effectiveOs: CuaPlatformMode =
    machineOs === "win32" || machineOs === "windows"
      ? "windows"
      : machineOs === "linux"
        ? "linux"
        : input.os === "windows"
          ? "windows"
          : input.os === "linux"
            ? "linux"
            : "macos";
  if (effectiveOs === "macos") {
    const installed = input.macPerms.cuaInstalled;
    const ready = installed && input.macPerms.accessibility && input.macPerms.screenRecording;
    return {
      platformMode: "macos",
      showMacTccRows: true,
      checked: input.macPerms.checked,
      installed,
      ready,
      installing: input.desktop?.reason === "installing",
      canInstall: false,
      installCommand: input.desktop?.install?.command ?? null,
      detail: null,
    };
  }

  const platformMode: CuaPlatformMode = effectiveOs;
  const desktop = input.desktop ?? null;
  const installing = desktop?.reason === "installing";
  const ready = desktop?.ready === true;
  const installed = ready;
  const missingForInstall = !ready && !installing && (desktop === null || desktop.nextStep === "install" || desktop.reason === "not-installed");
  const canInstall = missingForInstall && (desktop?.install?.auto ?? platformMode === "windows");
  const installCommand = desktop?.install?.command ?? (platformMode === "windows" ? DEFAULT_WINDOWS_INSTALL_COMMAND : null);

  return {
    platformMode,
    showMacTccRows: false,
    checked: desktop !== null || input.macPerms.checked,
    installed,
    ready,
    installing,
    canInstall,
    installCommand,
    detail: desktop?.detail ?? null,
  };
}
