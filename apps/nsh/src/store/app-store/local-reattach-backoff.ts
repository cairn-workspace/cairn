import type { HostConfig } from "../../api/types";

export const LOCAL_REATTACH_MAX_ATTEMPTS = 5;
export const LOCAL_REATTACH_BASE_DELAY_MS = 250;
export const LOCAL_REATTACH_MAX_DELAY_MS = 4_000;

export interface LocalReattachBackoffOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isFatal?: (err: unknown) => boolean;
  readonly shouldContinue: () => boolean;
  readonly isReady: (cfg: HostConfig) => boolean;
  readonly start: () => Promise<HostConfig>;
}

export type LocalReattachOutcome =
  | { readonly ok: true; readonly host: HostConfig; readonly attempts: number }
  | {
      readonly ok: false;
      readonly aborted: boolean;
      readonly fatal: boolean;
      readonly attempts: number;
      readonly error: unknown;
    };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function backoffDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const safeBase = Math.max(0, Math.floor(baseDelayMs));
  const safeMax = Math.max(safeBase, Math.floor(maxDelayMs));
  return Math.min(safeMax, safeBase * 2 ** Math.max(0, attempt - 1));
}

export async function runLocalReattachWithBackoff(
  options: LocalReattachBackoffOptions,
): Promise<LocalReattachOutcome> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? LOCAL_REATTACH_MAX_ATTEMPTS));
  const baseDelayMs = options.baseDelayMs ?? LOCAL_REATTACH_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? LOCAL_REATTACH_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!options.shouldContinue()) {
      return { ok: false, aborted: true, fatal: false, attempts: attempt - 1, error: null };
    }
    try {
      const refreshed = await options.start();
      if (!options.shouldContinue()) {
        return { ok: false, aborted: true, fatal: false, attempts: attempt, error: null };
      }
      if (options.isReady(refreshed)) {
        return { ok: true, host: refreshed, attempts: attempt };
      }
      lastError = new Error("Local host not ready");
    } catch (err) {
      if (!options.shouldContinue()) {
        return { ok: false, aborted: true, fatal: false, attempts: attempt, error: null };
      }
      if (options.isFatal?.(err)) {
        return { ok: false, aborted: false, fatal: true, attempts: attempt, error: err };
      }
      lastError = err;
    }
    if (attempt < maxAttempts) {
      await sleep(backoffDelayMs(attempt, baseDelayMs, maxDelayMs));
    }
  }
  return { ok: false, aborted: false, fatal: false, attempts: maxAttempts, error: lastError };
}
