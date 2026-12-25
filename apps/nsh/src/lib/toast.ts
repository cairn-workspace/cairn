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

export function toastTone(item: Pick<ToastItem, "message" | "tone">): ToastTone {
  if (item.tone) return item.tone;
  if (/[\u5931][\u8d25]|[\u51fa][\u9519]|[\u9519][\u8bef]|[\u62d2][\u7edd]|[\u65e0][\u6cd5]|[\u672a][\u4fdd][\u5b58]|[\u6ca1][\u6709][\u4fdd][\u5b58]|\b(failed|error|denied|cannot|could not|not saved)\b/i.test(item.message)) return "error";
  if (/[\u79bb][\u7ebf]|[\u7528][\u5b8c]|[\u8d85][\u8fc7]|[\u8bf7][\u5148]|[\u8bf7][\u7b49][\u5f85]|[\u6682]|[\u5c1a][\u672a]|[\u522b][\u5904]|\b(offline|exhausted|exceeds|please|waiting)\b/i.test(item.message)) return "warn";
  if (/[\u5df2]|[\u901a][\u8fc7]|[\u5b8c][\u6210]|[\u6210][\u529f]|\b(copied|saved|updated|removed|connected|completed)\b/i.test(item.message)) return "ok";
  return "info";
}

const SHORTEST_MS: Record<ToastTone, number> = { ok: 2600, info: 2600, warn: 5000, error: 6000 };
const WITH_ACTION_MS = 4200;
const LONGEST_MS = 12_000;
const READ_MS_PER_CHAR = 90;

export function toastDuration(item: Pick<ToastItem, "message" | "tone" | "action" | "durationMs">): number {
  if (item.durationMs !== undefined) return item.durationMs;
  const shortest = Math.max(SHORTEST_MS[toastTone(item)], item.action ? WITH_ACTION_MS : 0);
  return Math.min(LONGEST_MS, Math.max(shortest, 1000 + item.message.length * READ_MS_PER_CHAR));
}

export const toastRoom = signal(0);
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
  scheduleDismiss(toastDuration(item));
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
