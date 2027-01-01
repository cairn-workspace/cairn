import { lifecycle, reduceMotion, signal, untracked } from "nsh";
import { isAvailable } from "nsh/desktop";

const mainWindowVisible = signal(true);

export function setMainWindowVisible(visible: boolean): void {
  if (untracked(mainWindowVisible) !== visible) mainWindowVisible.set(visible);
}

export const inFront = () => !isAvailable || lifecycle() === "active";

export const motionActive = () => inFront() && mainWindowVisible() && !reduceMotion();

export const dimmedBehind = () => (inFront() ? "" : "opacity-40");
