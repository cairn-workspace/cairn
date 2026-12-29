import { computed, signal } from "nsh";
import { currentPlatformOs, isPlatformCapabilityNative } from "./platform/index";
import { spawn, type ChildProcess } from "process";
import type { LocalAwakeMode } from "../api/this-computer";

export const keepAwakeMode = signal<LocalAwakeMode>("off");
export const keepAwakeActive = signal(false);
export const keepAwakeError = signal<string | null>(null);
export const keepAwakeEnabled = computed(() => keepAwakeMode() !== "off");

type KeepAwakeBridge = {
  isActive: () => boolean;
  setMode: (mode: LocalAwakeMode) => Promise<{ mode: LocalAwakeMode; active: boolean }>;
};

let bridge: KeepAwakeBridge | null = null;
let awakeChild: ChildProcess | null = null;

export function configureKeepAwakeBridge(next: KeepAwakeBridge | null) {
  bridge = next;
}

export function applyKeepAwakeSnapshot(snapshot: { mode: LocalAwakeMode; active: boolean }) {
  keepAwakeMode.set(snapshot.mode);
  keepAwakeActive.set(snapshot.active);
  keepAwakeError.set(null);
}

function stopChild() {
  if (!awakeChild) return;
  const child = awakeChild;
  awakeChild = null;
  try {
    child.kill();
  } catch {
  }
}

function setLocalChild(mode: LocalAwakeMode) {
  if (mode === "off") {
    stopChild();
    keepAwakeMode.set("off");
    keepAwakeActive.set(false);
    keepAwakeError.set(null);
    return;
  }
  stopChild();
  let active = true;
  if (isPlatformCapabilityNative("keep_awake", currentPlatformOs())) {
    try {
      const child = spawn("/usr/bin/caffeinate", ["-di"]);
      awakeChild = child;
      child.on?.("exit", () => {
        if (awakeChild === child) {
          awakeChild = null;
          keepAwakeMode.set("off");
          keepAwakeActive.set(false);
        }
      });
    } catch {
      awakeChild = null;
      active = false;
    }
  }
  keepAwakeMode.set(mode);
  keepAwakeActive.set(active);
  keepAwakeError.set(null);
}

export async function setKeepAwakeMode(mode: LocalAwakeMode): Promise<boolean> {
  const prevMode = keepAwakeMode();
  const prevActive = keepAwakeActive();
  if (bridge?.isActive()) {
    stopChild();
    keepAwakeError.set(null);
    keepAwakeMode.set(mode);
    try {
      const next = await bridge.setMode(mode);
      keepAwakeMode.set(next.mode);
      keepAwakeActive.set(next.active);
      return true;
    } catch (err) {
      keepAwakeMode.set(prevMode);
      keepAwakeActive.set(prevActive);
      keepAwakeError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }
  setLocalChild(mode);
  return true;
}

export function setKeepAwake(on: boolean) {
  void setKeepAwakeMode(on ? "always" : "off");
}

export function toggleKeepAwake() {
  void setKeepAwakeMode(keepAwakeMode() === "off" ? "always" : "off");
}

export function disposeKeepAwake() {
  stopChild();
  keepAwakeMode.set("off");
  keepAwakeActive.set(false);
  keepAwakeError.set(null);
}
