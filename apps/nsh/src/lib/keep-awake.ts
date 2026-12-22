import { platform, signal } from "nsh";
import { spawn, type ChildProcess } from "process";

export const keepAwakeEnabled = signal(false);

let awakeChild: ChildProcess | null = null;

function stopChild() {
  if (!awakeChild) return;
  const child = awakeChild;
  awakeChild = null;
  try {
    child.kill();
  } catch {
  }
}

export function setKeepAwake(on: boolean) {
  if (on === keepAwakeEnabled()) return;
  if (!on) {
    stopChild();
    keepAwakeEnabled.set(false);
    return;
  }
  stopChild();
  if (platform.os === "macos") {
    try {
      const child = spawn("/usr/bin/caffeinate", ["-di"]);
      awakeChild = child;
      child.on?.("exit", () => {
        if (awakeChild === child) {
          awakeChild = null;
          keepAwakeEnabled.set(false);
        }
      });
    } catch {
      awakeChild = null;
    }
  }
  keepAwakeEnabled.set(true);
}

export function toggleKeepAwake() {
  setKeepAwake(!keepAwakeEnabled());
}

export function disposeKeepAwake() {
  stopChild();
  keepAwakeEnabled.set(false);
}
