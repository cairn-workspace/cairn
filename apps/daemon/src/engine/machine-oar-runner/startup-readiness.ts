export const DEFAULT_MCP_READINESS_GRACE_MS = 5_000;

export interface StartupReadinessGate {
  readonly isReady: () => boolean;
  readonly markReady: () => void;
  readonly waitForGrace: (idlePromise: Promise<void>, signal?: AbortSignal) => Promise<boolean>;
  readonly waitUntilReady: (options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<boolean>;
}

export function createStartupReadinessGate(options?: {
  readonly initiallyReady?: boolean;
  readonly graceMs?: number;
}): StartupReadinessGate {
  let ready = options?.initiallyReady ?? false;
  const graceMs = Math.max(0, Math.floor(options?.graceMs ?? DEFAULT_MCP_READINESS_GRACE_MS));
  let waiters: Array<(ok: boolean) => void> = [];

  const flushWaiters = (ok: boolean): void => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve(ok);
  };

  return {
    isReady: () => ready,
    markReady: () => {
      if (ready) return;
      ready = true;
      flushWaiters(true);
    },
    waitForGrace: async (idlePromise, signal) => {
      if (signal?.aborted) return false;
      if (graceMs === 0) return true;
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(ok);
        };
        const onAbort = (): void => finish(false);
        const timer = setTimeout(() => finish(true), graceMs);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
        void idlePromise.then(
          () => finish(true),
          () => finish(true),
        );
      });
    },
    waitUntilReady: async (waitOpts) => {
      if (ready) return true;
      if (waitOpts?.signal?.aborted) return false;
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          waitOpts?.signal?.removeEventListener('abort', onAbort);
          waiters = waiters.filter((fn) => fn !== onReady);
          resolve(ok);
        };
        const onReady = (ok: boolean): void => finish(ok);
        const onAbort = (): void => finish(false);
        const timeoutMs = waitOpts?.timeoutMs;
        const timer =
          timeoutMs !== undefined && timeoutMs >= 0
            ? setTimeout(() => finish(false), timeoutMs)
            : undefined;
        timer?.unref?.();
        waiters.push(onReady);
        waitOpts?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}
