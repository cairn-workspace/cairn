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
  if (/失败|出错|错误|拒绝|无法|未保存|没有保存/.test(item.message)) return "error";
  if (/离线|用完|超过|请先|请等待|暂|尚未|别处/.test(item.message)) return "warn";
  if (/已|通过|完成|成功|Copied|copied/.test(item.message)) return "ok";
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
