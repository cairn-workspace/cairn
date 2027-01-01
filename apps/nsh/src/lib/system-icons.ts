import { signal } from "nsh";
import { currentPlatformOs, isPlatformCapabilityNative } from "./platform/index";
import { run } from "process";
import { ALL_SF_SYMBOLS } from "../ui/icon-registry";

const SETTINGS_PANES = "/System/Library/ExtensionKit/Extensions";

export const SYSTEM_ICON_SOURCES = {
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
  "settings-general": [`${SETTINGS_PANES}/GeneralSettings.appex`, "/System/Applications/System Settings.app"],
  "settings-folder": ["/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericFolderIcon.icns", "public.folder"],
  "settings-models": ["/System/Applications/Siri AI.app", `${SETTINGS_PANES}/SiriPreferenceExtension.appex`, "/System/Applications/Siri.app"],
  "settings-monitor": [`${SETTINGS_PANES}/DisplaysExt.appex`],
  "settings-globe": [`${SETTINGS_PANES}/Network.appex`],
  "settings-layers": ["/System/Applications/Shortcuts.app"],
  "settings-clock": ["/System/Applications/Clock.app"],
  "settings-usage": [`${SETTINGS_PANES}/ScreenTimePreferencesExtension.appex`],
  "settings-sliders": [`${SETTINGS_PANES}/ControlCenterSettings.appex`],
  "settings-search": [`${SETTINGS_PANES}/SpotlightPreferenceExtension.appex`],
  "settings-message": ["/System/Applications/Messages.app"],
  "settings-key": ["/System/Applications/Passwords.app", `${SETTINGS_PANES}/Touch ID & Password.appex`],
  "settings-microphone": ["/System/Applications/VoiceMemos.app", `${SETTINGS_PANES}/Sound.appex`],
  "settings-route": ["/System/Applications/Utilities/Console.app"],
  "settings-file-text": ["/System/Applications/Notes.app", "/System/Applications/TextEdit.app"],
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

const KIND_BY_PLATFORM: Record<string, DeviceKind> = {
  darwin: "mac",
  linux: "linux",
  win32: "windows",
  ios: "iphone",
  android: "android",
};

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
  if (system === "iphone" && named === "ipad") return "ipad";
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

export type SystemSymbolName =
  | "desktopcomputer"
  | "cup.and.saucer.fill"
  | "gearshape.fill"
  | "chevron.backward"
  | "chevron.forward";

const DRAW_ICONS = `
ObjC.import("AppKit");
function iconOf(source) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  if (source.startsWith("/")) {
    if (!$.NSFileManager.defaultManager.fileExistsAtPath(source)) return null;
    if (source.endsWith(".icns")) {
      const loaded = $.NSImage.alloc.initWithContentsOfFile(source);
      return loaded.isNil() ? null : loaded;
    }
    return workspace.iconForFile(source);
  }
  const type = $.NSClassFromString("UTType").typeWithIdentifier(source);
  return type.isNil() ? null : workspace.iconForContentType(type);
}
function bitmapPng(image, px, fitAspect) {
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, px, px, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
  let rect = $.NSMakeRect(0, 0, px, px);
  if (fitAspect) {
    const sz = image.size;
    const w = sz.width || px;
    const h = sz.height || px;
    const scale = Math.min((px * 0.88) / w, (px * 0.88) / h);
    const dw = w * scale;
    const dh = h * scale;
    rect = $.NSMakeRect((px - dw) / 2, (px - dh) / 2, dw, dh);
  }
  image.drawInRectFromRectOperationFraction(rect, $.NSZeroRect, $.NSCompositingOperationCopy, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  return ObjC.unwrap(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0));
}
function templateSymbol(name, px) {
  const base = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(name, $());
  if (base.isNil()) return null;
  const color = $.NSColor.colorWithSRGBRedGreenBlueAlpha(1, 1, 1, 1);
  const cfg = $.NSImageSymbolConfiguration.configurationWithPointSizeWeight(px * 0.44, $.NSFontWeightMedium)
    .configurationByApplyingConfiguration($.NSImageSymbolConfiguration.configurationWithHierarchicalColor(color));
  const styled = base.imageWithSymbolConfiguration(cfg);
  return styled.isNil() ? null : bitmapPng(styled, px, true);
}
function run(argv) {
  const px = 128;
  const drawn = {};
  const templates = {};
  for (const [name, sources] of Object.entries(JSON.parse(argv[0]))) {
    const icon = sources.reduce((found, source) => found ?? iconOf(source), null);
    if (!icon) continue;
    drawn[name] = bitmapPng(icon, px, false);
  }
  for (const name of JSON.parse(argv[1])) {
    const png = templateSymbol(name, 64);
    if (png) templates[name] = png;
  }
  return JSON.stringify({ icons: drawn, templates });
}`;

export const systemIcons = signal<Partial<Record<SystemIconName, string>>>({});
export const systemSymbolTemplates = signal<Partial<Record<string, string>>>({});

export async function loadSystemIcons(): Promise<void> {
  if (!isPlatformCapabilityNative("appkit_native_controls", currentPlatformOs())) return;
  const drawn = await run(
    "/bin/zsh",
    ["-c", '/usr/bin/osascript -l JavaScript -e "$1" "$2" "$3"', "icons", DRAW_ICONS, JSON.stringify(SYSTEM_ICON_SOURCES), JSON.stringify(ALL_SF_SYMBOLS)],
    { timeoutMs: 25000 },
  ).catch(() => null);
  if (drawn?.code !== 0) return;
  const parsed = JSON.parse(drawn.stdout) as {
    icons?: Partial<Record<SystemIconName, string>>;
    templates?: Partial<Record<string, string>>;
  };
  if (parsed.icons) {
    systemIcons.set(
      Object.fromEntries(Object.entries(parsed.icons).map(([name, png]) => [name, `data:image/png;base64,${png}`])),
    );
  }
  if (parsed.templates) {
    systemSymbolTemplates.set(
      Object.fromEntries(Object.entries(parsed.templates).map(([name, png]) => [name, `data:image/png;base64,${png}`])),
    );
  }
}
