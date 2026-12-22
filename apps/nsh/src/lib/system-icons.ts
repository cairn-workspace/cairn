import { platform, signal } from "nsh";
import { run } from "process";

const SETTINGS_PANES = "/System/Library/ExtensionKit/Extensions";

const SYSTEM_ICON_SOURCES = {
  "mac-mini": ["com.apple.macmini-2024", "com.apple.macmini"],
  "mac-studio": ["com.apple.macstudio"],
  "mac-pro": ["com.apple.macpro-2019", "com.apple.macpro"],
  "macbook-air": ["com.apple.macbookair-13-2022-silver", "com.apple.macbookair"],
  "macbook-pro": ["com.apple.macbookpro-14-2021-silver", "com.apple.macbookpro"],
  imac: ["com.apple.imac-2021-silver", "com.apple.imac"],
  mac: ["com.apple.mac"],
  iphone: ["com.apple.iphone-18-pro-1", "com.apple.iphone-16-1", "com.apple.iphone"],
  ipad: ["com.apple.ipad-pro-11-1", "com.apple.ipad"],
  privacy: [`${SETTINGS_PANES}/SecurityPrivacyExtension.appex`],
  accessibility: [`${SETTINGS_PANES}/AccessibilitySettingsExtension.appex`],
  notifications: [`${SETTINGS_PANES}/NotificationsSettings.appex`],
  screenshot: ["/System/Applications/Utilities/Screenshot.app"],
  safari: ["/System/Cryptexes/App/System/Applications/Safari.app", "/Applications/Safari.app"],
} as const;

export type SystemIconName = keyof typeof SYSTEM_ICON_SOURCES;

export type LinuxDistroKind =
  | "ubuntu"
  | "arch"
  | "debian"
  | "fedora"
  | "nixos"
  | "alpine"
  | "manjaro"
  | "opensuse"
  | "centos"
  | "rocky"
  | "gentoo"
  | "kali";

export type DeviceKind =
  | "mac-mini"
  | "mac-studio"
  | "mac-pro"
  | "macbook-air"
  | "macbook-pro"
  | "imac"
  | "mac"
  | "iphone"
  | "ipad"
  | "android"
  | "linux"
  | LinuxDistroKind
  | "windows";

const LINUX_DISTRO_ALIASES: Record<string, LinuxDistroKind> = {
  ubuntu: "ubuntu",
  arch: "arch",
  archlinux: "arch",
  debian: "debian",
  fedora: "fedora",
  nixos: "nixos",
  alpine: "alpine",
  alpinelinux: "alpine",
  manjaro: "manjaro",
  opensuse: "opensuse",
  "opensuse-leap": "opensuse",
  "opensuse-tumbleweed": "opensuse",
  centos: "centos",
  rocky: "rocky",
  rockylinux: "rocky",
  gentoo: "gentoo",
  kali: "kali",
  kalilinux: "kali",
};

const LINUX_DISTRO_LABELS: Record<LinuxDistroKind, string> = {
  ubuntu: "Ubuntu",
  arch: "Arch Linux",
  debian: "Debian",
  fedora: "Fedora",
  nixos: "NixOS",
  alpine: "Alpine Linux",
  manjaro: "Manjaro",
  opensuse: "openSUSE",
  centos: "CentOS",
  rocky: "Rocky Linux",
  gentoo: "Gentoo",
  kali: "Kali Linux",
};

export function normalizeLinuxDistro(osDistribution?: string | null): LinuxDistroKind | null {
  if (!osDistribution) return null;
  const key = osDistribution.trim().toLowerCase();
  return LINUX_DISTRO_ALIASES[key] ?? null;
}

export function linuxDistroLabel(osDistribution?: string | null): string {
  const kind = normalizeLinuxDistro(osDistribution);
  return kind ? LINUX_DISTRO_LABELS[kind] : "Linux";
}

const KIND_BY_NAME: readonly (readonly [DeviceKind, RegExp])[] = [
  ["iphone", /iphone/i],
  ["ipad", /ipad/i],
  ["android", /android|pixel/i],
  ["mac-mini", /mac ?mini/i],
  ["mac-studio", /mac ?studio/i],
  ["mac-pro", /mac ?pro\b/i],
  ["macbook-air", /macbook ?air/i],
  ["macbook-pro", /macbook/i],
  ["imac", /imac/i],
];

const KIND_BY_PLATFORM: Record<string, DeviceKind> = { darwin: "mac", linux: "linux", win32: "windows" };

const APPLE_COMPUTERS: readonly DeviceKind[] = ["mac-mini", "mac-studio", "mac-pro", "macbook-air", "macbook-pro", "imac"];

const DISTRO_BY_NAME: readonly (readonly [LinuxDistroKind, RegExp])[] = [
  ["ubuntu", /\bubuntu\b/i],
  ["arch", /\barch(?:linux)?\b/i],
  ["debian", /\bdebian\b/i],
  ["fedora", /\bfedora\b/i],
  ["nixos", /\bnixos\b/i],
  ["alpine", /\balpine\b/i],
  ["manjaro", /\bmanjaro\b/i],
  ["opensuse", /\bopensuse\b/i],
  ["centos", /\bcentos\b/i],
  ["rocky", /\brocky\b/i],
  ["gentoo", /\bgentoo\b/i],
  ["kali", /\bkali\b/i],
];

export function deviceKind(
  name: string,
  osPlatform?: string | null,
  osDistribution?: string | null,
): DeviceKind | null {
  const named = KIND_BY_NAME.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
  const system = osPlatform ? KIND_BY_PLATFORM[osPlatform] : undefined;
  const distro = normalizeLinuxDistro(osDistribution);
  if (system === "linux") {
    return distro ?? DISTRO_BY_NAME.find(([, pattern]) => pattern.test(name))?.[0] ?? "linux";
  }
  if (system && system !== "mac") return system;
  if (system === "mac") return named && APPLE_COMPUTERS.includes(named) ? named : "mac";
  if (named) return named;
  if (distro) return distro;
  if (/mac/i.test(name)) return "mac";
  const nameDistro = DISTRO_BY_NAME.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
  if (nameDistro) return nameDistro;
  if (/linux/i.test(name)) return "linux";
  return /windows/i.test(name) ? "windows" : null;
}

const DRAW_ICONS = `
ObjC.import("AppKit");
function iconOf(source) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  if (source.startsWith("/")) {
    return $.NSFileManager.defaultManager.fileExistsAtPath(source) ? workspace.iconForFile(source) : null;
  }
  const type = $.NSClassFromString("UTType").typeWithIdentifier(source);
  return type.isNil() ? null : workspace.iconForContentType(type);
}
function run(argv) {
  const px = 128;
  const drawn = {};
  for (const [name, sources] of Object.entries(JSON.parse(argv[0]))) {
    const icon = sources.reduce((found, source) => found ?? iconOf(source), null);
    if (!icon) continue;
    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, px, px, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
    $.NSGraphicsContext.saveGraphicsState;
    $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
    icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, px, px), $.NSZeroRect, $.NSCompositingOperationCopy, 1);
    $.NSGraphicsContext.restoreGraphicsState;
    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
    drawn[name] = ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  }
  return JSON.stringify(drawn);
}`;

export const systemIcons = signal<Partial<Record<SystemIconName, string>>>({});

export async function loadSystemIcons(): Promise<void> {
  if (platform.os !== "macos") return;
  const drawn = await run(
    "/bin/zsh",
    ["-c", '/usr/bin/osascript -l JavaScript -e "$1" "$2"', "icons", DRAW_ICONS, JSON.stringify(SYSTEM_ICON_SOURCES)],
    { timeoutMs: 15000 },
  ).catch(() => null);
  if (drawn?.code !== 0) return;
  const pngs = JSON.parse(drawn.stdout) as Partial<Record<SystemIconName, string>>;
  systemIcons.set(
    Object.fromEntries(Object.entries(pngs).map(([name, png]) => [name, `data:image/png;base64,${png}`])),
  );
}
