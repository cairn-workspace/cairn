export type QuotaEnsureTrigger =
  | "panel_open"
  | "workbench_visible"
  | "tray_open"
  | "manual_refresh";

export interface QuotaEnsureBody {
  readonly trigger: QuotaEnsureTrigger;
  readonly machineIds?: readonly string[];
}

export interface QuotaEnsureGate {
  open(trigger: QuotaEnsureTrigger, machineIds?: readonly string[]): boolean;
  foreground(): boolean;
  manual(): boolean;
}

const DEFAULT_COALESCE_MS = 30_000;
const DEFAULT_FOREGROUND_COOLDOWN_MS = 600_000;

/**
 * Pure, timer-free client coalescer for event-driven Antigravity quota refresh.
 * T1 panel opens coalesce within coalesceMs; T2 foreground focus never fires within
 * foregroundCooldownMs of the last request of any kind; manual top-bar refresh always
 * dispatches and resets both windows. Failures are swallowed by callers and never
 * clear cached bars. No setInterval or trailing timer ever schedules work by itself.
 */
export function createQuotaEnsureGate(options: {
  readonly post: (body: QuotaEnsureBody) => Promise<unknown>;
  readonly now?: () => number;
  readonly coalesceMs?: number;
  readonly foregroundCooldownMs?: number;
}): QuotaEnsureGate {
  const now = options.now ?? (() => Date.now());
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const foregroundCooldownMs = options.foregroundCooldownMs ?? DEFAULT_FOREGROUND_COOLDOWN_MS;
  let lastSentAt: number | null = null;

  const send = (body: QuotaEnsureBody) => {
    lastSentAt = now();
    void options.post(body).catch(() => undefined);
  };

  return {
    open(trigger, machineIds) {
      const t = now();
      if (lastSentAt !== null && t - lastSentAt < coalesceMs) return false;
      send({
        trigger,
        ...(machineIds !== undefined && machineIds.length > 0 ? { machineIds } : {}),
      });
      return true;
    },
    foreground() {
      const t = now();
      if (lastSentAt !== null && t - lastSentAt < foregroundCooldownMs) return false;
      send({ trigger: "workbench_visible" });
      return true;
    },
    manual() {
      send({ trigger: "manual_refresh" });
      return true;
    },
  };
}
