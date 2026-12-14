export class KeyedWakeup {
  private readonly listeners = new Map<string, Set<() => void>>();

  notify(key: string): void {
    const waiters = this.listeners.get(key);
    if (waiters === undefined) return;
    this.listeners.delete(key);
    for (const wake of waiters) wake();
  }

  wait(key: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (timeoutMs <= 0 || signal?.aborted === true) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        const set = this.listeners.get(key);
        if (set !== undefined) {
          set.delete(done);
          if (set.size === 0) this.listeners.delete(key);
        }
        resolve();
      };
      let set = this.listeners.get(key);
      if (set === undefined) {
        set = new Set();
        this.listeners.set(key, set);
      }
      set.add(done);
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
