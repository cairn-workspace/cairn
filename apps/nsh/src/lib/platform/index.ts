import { platform } from "nsh";
import { normalizeOsVersion } from "../../../../../packages/shared/src/tools/os-version";
import {
  type DesktopPlatformOs,
  getPlatformCapabilityState,
  isPlatformCapabilityNative,
  normalizeDesktopOs,
  PLATFORM_CAPABILITIES,
  type PlatformCapabilityEntry,
  type PlatformCapabilityId,
  type PlatformCapabilityState,
} from "./capabilities";

export {
  type DesktopPlatformOs,
  getPlatformCapabilityState,
  isPlatformCapabilityNative,
  normalizeDesktopOs,
  PLATFORM_CAPABILITIES,
  type PlatformCapabilityEntry,
  type PlatformCapabilityId,
  type PlatformCapabilityState,
};

export function currentPlatformOs(): string {
  return platform.os;
}

export function isMacDesktop(os: string = platform.os): boolean {
  return os === "macos";
}

export function isWindowsDesktop(os: string = platform.os): boolean {
  return os === "windows";
}

export function supportsQuitUpdateHandoff(os: string = platform.os): boolean {
  return os === "windows" || os === "macos";
}

export function isPhonePlatform(os: string = platform.os): boolean {
  return os === "ios" || os === "android";
}

export function localHostConfigPath(
  home: string,
  os: string = platform.os,
  env?: Record<string, string | undefined>,
): string {
  if (os === "macos") {
    return `${home}/Library/Application Support/com.xiechimon.cairn/cairn-host.json`;
  }
  if (os === "windows") {
    const base = env?.APPDATA || `${home}/AppData/Roaming`;
    return `${base}/com.xiechimon.cairn/cairn-host.json`;
  }
  const base = env?.XDG_CONFIG_HOME || `${home}/.config`;
  return `${base}/com.xiechimon.cairn/cairn-host.json`;
}

export function defaultAppOpenCommand(
  path: string,
  os: string = platform.os,
): { command: string; args: string[] } | null {
  if (os === "macos") {
    return { command: "/bin/zsh", args: ["-c", 'exec /usr/bin/open -- "$1"', "open", path] };
  }
  if (os === "linux") {
    return { command: "xdg-open", args: [path] };
  }
  if (os === "windows") {
    return { command: "cmd.exe", args: ["/c", "start", "", path] };
  }
  return null;
}

export function quickLookCommand(
  path: string,
  os: string = platform.os,
): { command: string; args: string[] } | null {
  if (os === "macos") {
    return { command: "/usr/bin/qlmanage", args: ["-p", path] };
  }
  return defaultAppOpenCommand(path, os);
}

const SPLIT_PDF = `function run([path, folder]) {
  ObjC.import("Quartz");
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
  if (doc.isNil() || doc.isLocked) throw new Error("unreadable");
  for (let i = 0; i < Number(doc.pageCount); i += 1) doc.pageAtIndex(i).dataRepresentation.writeToFileAtomically(folder + "/" + i + ".pdf", true);
}`;

/** Writes the pages of a PDF, or an Office file as a web page, into `folder`; only macOS ships these tools. */
export function documentConvertCommand(
  path: string,
  folder: string,
  os: string = platform.os,
): { command: string; args: string[] } | null {
  if (os !== "macos") return null;
  return /\.pdf$/i.test(path)
    ? { command: "/usr/bin/osascript", args: ["-l", "JavaScript", "-e", SPLIT_PDF, path, folder] }
    : { command: "/usr/bin/qlmanage", args: ["-p", "-o", folder, path] };
}

export function isWebPlatform(os: string = platform.os): boolean {
  return os === "web";
}

export function isApplePlatform(os: string = platform.os): boolean {
  return os === "macos" || os === "ios";
}

export function hasDesktopWindowMaterial(os: string = platform.os): boolean {
  return os === "macos" || os === "windows";
}

export function usesMacWindowChrome(os: string = platform.os): boolean {
  return os === "macos";
}

export function hasNativeMacControls(os: string = platform.os): boolean {
  return os === "macos";
}

export function usesAppleKeyboardSymbols(os: string = platform.os): boolean {
  return os === "macos";
}

export function defaultDeviceName(os: string = platform.os): string {
  if (os === "macos") return "Cairn macOS";
  if (os === "windows") return "Cairn Windows";
  if (os === "ios") return "Cairn iOS";
  return "Cairn";
}

export function platformDisplayName(os: string = platform.os): string {
  if (os === "windows") return "Windows";
  if (os === "macos") return "macOS";
  return os;
}

export function platformSystemSummary(
  arch: string,
  os: string = platform.os,
  version: string = platform.version,
): string {
  return [platformDisplayName(os), normalizeOsVersion(os, version), arch]
    .filter(Boolean)
    .join(" ");
}

export type GlassMaterial = "liquid" | "blur" | "opaque";

export function resolveGlassMaterial(
  os: string = platform.os,
  version: string = platform.version,
): GlassMaterial {
  const major = Number.parseInt(version, 10);
  if (os === "macos" || os === "ios") {
    return Number.isNaN(major) || major <= 0 || major >= 26 ? "liquid" : "blur";
  }
  if (os === "android") {
    if (Number.isNaN(major)) return "opaque";
    return major >= 33 ? "liquid" : major >= 31 ? "blur" : "opaque";
  }
  if (os === "linux") return "opaque";
  return "blur";
}

export function blurFillAlpha(base: number, os: string = platform.os): number {
  return os === "windows" ? 0.96 : base;
}
