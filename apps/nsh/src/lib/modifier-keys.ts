import { type KeyEvent, signal } from "nsh";

export const cmdKeyHeld = signal(false);

export const isQueueChordHeld = (): boolean => cmdKeyHeld();

export function syncModifierKey(
  event: Pick<KeyEvent, "key" | "modifiers">,
  down: boolean,
): void {
  const isMeta = event.key === "Meta" || event.key === "OS" || event.modifiers.platform;
  if (down) {
    if (isMeta) cmdKeyHeld.set(true);
    return;
  }
  if (event.key === "Meta" || event.key === "OS" || !event.modifiers.platform) {
    cmdKeyHeld.set(false);
  }
}

export function resetModifierKeys(): void {
  cmdKeyHeld.set(false);
}
