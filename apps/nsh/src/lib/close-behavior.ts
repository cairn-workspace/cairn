import { Storage, signal } from "nsh";
import { STORAGE_KEYS } from "./storage-keys";

export type CloseBehavior = "tray" | "quit";

export const DEFAULT_CLOSE_BEHAVIOR: CloseBehavior = "tray";

export function normalizeCloseBehavior(raw: string | null | undefined): CloseBehavior {
  return raw === "quit" ? "quit" : DEFAULT_CLOSE_BEHAVIOR;
}

export function resolveMainWindowCloseAction(options: {
  behavior: CloseBehavior;
  trayAvailable: boolean;
}): CloseBehavior {
  if (!options.trayAvailable) return "quit";
  return options.behavior === "quit" ? "quit" : "tray";
}

export function resolveApplicationQuitMode(options: {
  behavior: CloseBehavior;
  trayAvailable: boolean;
}): "explicit" | "lastWindowClosed" {
  return resolveMainWindowCloseAction(options) === "tray" ? "explicit" : "lastWindowClosed";
}

export const closeBehavior = signal<CloseBehavior>(DEFAULT_CLOSE_BEHAVIOR);

let closeBehaviorTouched = false;

export function setCloseBehavior(next: CloseBehavior): CloseBehavior {
  closeBehaviorTouched = true;
  const normalized = normalizeCloseBehavior(next);
  closeBehavior.set(normalized);
  void Storage.setItem(STORAGE_KEYS.CLOSE_BEHAVIOR, normalized).catch(() => {});
  return normalized;
}

export async function loadCloseBehavior(): Promise<CloseBehavior> {
  const raw = await Storage.getItem(STORAGE_KEYS.CLOSE_BEHAVIOR).catch(() => null);
  if (closeBehaviorTouched) return closeBehavior();
  const resolved = normalizeCloseBehavior(raw);
  closeBehavior.set(resolved);
  return resolved;
}
