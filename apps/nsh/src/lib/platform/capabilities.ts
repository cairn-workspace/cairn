export type PlatformCapabilityState = "native" | "fallback" | "web_fallback" | "os_only";

export type DesktopPlatformOs = "macos" | "windows" | "linux";

export interface PlatformCapabilityEntry {
  readonly id: PlatformCapabilityId;
  readonly macos: PlatformCapabilityState;
  readonly windows: PlatformCapabilityState;
  readonly linux: PlatformCapabilityState;
  readonly reason: string;
}

export type PlatformCapabilityId =
  | "appkit_native_controls"
  | "vibrancy_backdrop"
  | "quick_look_preview"
  | "macos_cua_permissions"
  | "system_dictation"
  | "window_zoom_suppression"
  | "keep_awake"
  | "system_voice_tts"
  | "hardware_gpu_detection";

export const PLATFORM_CAPABILITIES: Record<PlatformCapabilityId, PlatformCapabilityEntry> = {
  appkit_native_controls: {
    id: "appkit_native_controls",
    macos: "native",
    windows: "fallback",
    linux: "fallback",
    reason: "AppKit switch, spinner, scroller, date picker, and sheet controls have cross-platform nsh fallbacks.",
  },
  vibrancy_backdrop: {
    id: "vibrancy_backdrop",
    macos: "native",
    windows: "fallback",
    linux: "fallback",
    reason: "macOS uses native vibrancy material while Windows and Linux render GlassFill shader or frosted fallback.",
  },
  quick_look_preview: {
    id: "quick_look_preview",
    macos: "native",
    windows: "fallback",
    linux: "fallback",
    reason: "macOS invokes qlmanage while Windows and Linux delegate to the default shell opener.",
  },
  macos_cua_permissions: {
    id: "macos_cua_permissions",
    macos: "os_only",
    windows: "fallback",
    linux: "fallback",
    reason: "TCC Accessibility and Screen Recording permission probes exist only on macOS.",
  },
  system_dictation: {
    id: "system_dictation",
    macos: "native",
    windows: "fallback",
    linux: "fallback",
    reason: "macOS uses SFSpeechRecognizer while Windows and Linux fall back to cloud transcription.",
  },
  window_zoom_suppression: {
    id: "window_zoom_suppression",
    macos: "os_only",
    windows: "fallback",
    linux: "fallback",
    reason: "Disabling AppKit popup window zoom animation applies exclusively to macOS NSWindow.",
  },
  keep_awake: {
    id: "keep_awake",
    macos: "native",
    windows: "fallback",
    linux: "fallback",
    reason: "macOS uses caffeinate while other desktop platforms degrade cleanly without blocking execution.",
  },
  system_voice_tts: {
    id: "system_voice_tts",
    macos: "native",
    windows: "native",
    linux: "fallback",
    reason: "Both macOS AVSpeechSynthesizer and Windows WinRT SpeechSynthesizer are implemented natively.",
  },
  hardware_gpu_detection: {
    id: "hardware_gpu_detection",
    macos: "native",
    windows: "native",
    linux: "native",
    reason: "Graphics adapter probing is implemented for macOS, Windows DXGI, and Linux.",
  },
};

export function normalizeDesktopOs(os: string): DesktopPlatformOs {
  if (os === "macos" || os === "darwin") return "macos";
  if (os === "windows" || os === "win32") return "windows";
  return "linux";
}

export function getPlatformCapabilityState(
  id: PlatformCapabilityId,
  os: string,
): PlatformCapabilityState {
  const entry = PLATFORM_CAPABILITIES[id];
  const normalized = normalizeDesktopOs(os);
  return entry[normalized];
}

export function isPlatformCapabilityNative(id: PlatformCapabilityId, os: string): boolean {
  const state = getPlatformCapabilityState(id, os);
  return state === "native" || state === "os_only";
}
