import { signal } from "nsh";

export const toastMessage = signal<string | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showToast(msg: string) {
  toastMessage.set(msg);
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastMessage.set(null), 2600);
}
