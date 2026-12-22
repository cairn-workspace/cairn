import { batch, signal } from "nsh";

export type ToastTone = "ok" | "info" | "warn" | "error";

export interface ToastAction {
  label: string;
  testID?: string;
  onPress: () => void;
}

export interface ToastItem {
  id: number;
  message: string;
  tone?: ToastTone;
  loading?: boolean;
  action?: ToastAction;
  durationMs?: number;
}

export interface ShowToastOptions {
  tone?: ToastTone;
  loading?: boolean;
  action?: ToastAction;
  durationMs?: number;
}

export const toastMessage = signal<string | null>(null);
export const toastState = signal<ToastItem | null>(null);

let toastId = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastPaused = false;

function clearToastTimer() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
}

function scheduleDismiss(ms: number) {
  clearToastTimer();
  if (toastPaused) return;
  toastTimer = setTimeout(() => {
    batch(() => {
      toastState.set(null);
      toastMessage.set(null);
    });
  }, ms);
}

export function showToast(msg: string, options?: ShowToastOptions) {
  const item: ToastItem = {
    id: ++toastId,
    message: msg,
    tone: options?.tone,
    loading: options?.loading,
    action: options?.action,
    durationMs: options?.durationMs,
  };
  batch(() => {
    toastState.set(item);
    toastMessage.set(msg);
  });
  clearToastTimer();
  if (item.loading) return;
  scheduleDismiss(item.durationMs ?? (item.action ? 4200 : 2600));
}

export function dismissToast() {
  toastPaused = false;
  clearToastTimer();
  batch(() => {
    toastState.set(null);
    toastMessage.set(null);
  });
}

export function pauseToastDismiss() {
  toastPaused = true;
  clearToastTimer();
}

export function resumeToastDismiss() {
  toastPaused = false;
  const current = toastState();
  if (!current || current.loading) return;
  scheduleDismiss(1400);
}
