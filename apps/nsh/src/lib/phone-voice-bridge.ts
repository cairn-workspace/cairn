import type { LayoutAnimationConfig } from "nsh";
import { currentPlatformOs } from "./platform/index";
import { animateLayout } from "./animate-layout";
import { Microphone } from "cairn/native";

export const IOS_KEYBOARD_SPRING_MS = 250;
export const IOS_KEYBOARD_SPRING_DAMPING = 0.96;
const DOCK_MIN_BOTTOM_PX = 12;

export const IOS_KEYBOARD_SPRING_CONFIG: LayoutAnimationConfig = {
  duration: IOS_KEYBOARD_SPRING_MS,
  update: { type: "spring", springDamping: IOS_KEYBOARD_SPRING_DAMPING },
  create: { type: "easeOut", property: "opacity", duration: 180 },
  delete: { type: "easeIn", property: "opacity", duration: 140 },
};

export type MicPermissionState = "granted" | "denied" | "unavailable" | "simulator";
export type AudioSessionCategory = "playAndRecord" | "ambient";
export type MicFailureReason = "audio-capture" | "not-allowed";

export interface MicCapabilityProbe {
  status: MicPermissionState;
  canCapture: boolean;
  category: AudioSessionCategory;
  reason?: MicFailureReason;
}

export interface VoiceBridgeAdapters {
  platformOs?: string;
  isSimulator?: boolean;
  present?: () => boolean;
  allowed?: () => boolean;
  listen?: (echoFree: boolean) => boolean;
  rest?: () => void;
  level?: () => number;
  take?: () => Uint8Array;
}

export interface AcquiredAudioStream {
  ok: boolean;
  status: MicPermissionState;
  reason?: MicFailureReason;
  echoFree: boolean;
  level: () => number;
  take: () => Uint8Array;
  stop: () => void;
}

export interface KeyboardFrameSnapshot {
  height: number;
  durationMs?: number;
}

export interface KeyboardSpringSyncState {
  height: number;
  visible: boolean;
  paddingBottom: number;
  animate: boolean;
  durationMs: number;
}

const EMPTY_PCM = new Uint8Array(0);
const NOOP = () => {};

function defaultVoiceAdapters(): VoiceBridgeAdapters {
  return {
    platformOs: currentPlatformOs(),
    isSimulator: false,
    present: () => Microphone.present(),
    allowed: () => Microphone.allowed(),
    listen: (echoFree) => Microphone.listen(echoFree),
    rest: () => Microphone.rest(),
    level: () => Microphone.level(),
    take: () => Microphone.take(),
  };
}

export function probeMicCapability(adapters: VoiceBridgeAdapters = defaultVoiceAdapters()): MicCapabilityProbe {
  if (adapters.isSimulator) {
    return { status: "simulator", canCapture: false, category: "ambient", reason: "audio-capture" };
  }
  let hasHardware = false;
  try {
    hasHardware = typeof adapters.present === "function" ? Boolean(adapters.present()) : false;
  } catch {
    hasHardware = false;
  }
  if (!hasHardware) {
    return { status: "unavailable", canCapture: false, category: "ambient", reason: "audio-capture" };
  }
  let hasPermission = false;
  try {
    hasPermission = typeof adapters.allowed === "function" ? Boolean(adapters.allowed()) : false;
  } catch {
    hasPermission = false;
  }
  if (!hasPermission) {
    return { status: "denied", canCapture: false, category: "ambient", reason: "not-allowed" };
  }
  return { status: "granted", canCapture: true, category: "playAndRecord" };
}

export function acquireAudioStream(
  adapters: VoiceBridgeAdapters = defaultVoiceAdapters(),
  options?: { preferEchoCancellation?: boolean },
): AcquiredAudioStream {
  const probe = probeMicCapability(adapters);
  if (!probe.canCapture) {
    return {
      ok: false,
      status: probe.status,
      ...(probe.reason ? { reason: probe.reason } : {}),
      echoFree: false,
      level: () => 0,
      take: () => EMPTY_PCM,
      stop: NOOP,
    };
  }
  const listen = adapters.listen;
  if (typeof listen !== "function") {
    return { ok: false, status: "unavailable", reason: "audio-capture", echoFree: false, level: () => 0, take: () => EMPTY_PCM, stop: NOOP };
  }
  const preferEcho = options?.preferEchoCancellation === true;
  let echoFree = false;
  let started = false;
  try {
    if (preferEcho) {
      echoFree = Boolean(listen(true));
      started = echoFree;
    }
    if (!started) started = Boolean(listen(false));
  } catch {
    started = false;
  }
  if (!started) {
    return { ok: false, status: "unavailable", reason: "audio-capture", echoFree: false, level: () => 0, take: () => EMPTY_PCM, stop: NOOP };
  }
  let stopped = false;
  return {
    ok: true,
    status: "granted",
    echoFree,
    level: () => (stopped || typeof adapters.level !== "function" ? 0 : adapters.level()),
    take: () => (stopped || typeof adapters.take !== "function" ? EMPTY_PCM : adapters.take()),
    stop: () => {
      if (stopped) return;
      stopped = true;
      try {
        adapters.rest?.();
      } catch {}
    },
  };
}

export function computeKeyboardSpringSync(
  prevHeight: number,
  next: KeyboardFrameSnapshot,
  safeBottom: number,
  reducedMotion: boolean,
): KeyboardSpringSyncState {
  const prev = Number.isFinite(prevHeight) ? Math.max(0, Math.round(prevHeight)) : 0;
  const height = Number.isFinite(next.height) ? Math.max(0, Math.round(next.height)) : 0;
  const safe = Number.isFinite(safeBottom) ? Math.max(0, Math.round(safeBottom)) : 0;
  const visible = height > 0;
  const paddingBottom = visible ? DOCK_MIN_BOTTOM_PX : Math.max(DOCK_MIN_BOTTOM_PX, safe);
  const animate = !reducedMotion && height !== prev;
  const durationMs = animate
    ? next.durationMs && Number.isFinite(next.durationMs) && next.durationMs > 0
      ? Math.round(next.durationMs)
      : IOS_KEYBOARD_SPRING_MS
    : 0;
  return { height, visible, paddingBottom, animate, durationMs };
}

export function configureKeyboardSpringAnimation(sync: KeyboardSpringSyncState): void {
  if (!sync.animate) return;
  animateLayout("keyboard", sync.durationMs);
}
