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
  let lastAnySentAt: number | null = null;
  let lastUnscopedSentAt: number | null = null;
  const lastMachineSentAt = new Map<string, number>();

  const send = (body: QuotaEnsureBody, t: number) => {
    lastAnySentAt = t;
    void options.post(body).catch(() => undefined);
  };

  return {
    open(trigger, machineIds) {
      const t = now();
      if (machineIds !== undefined && machineIds.length > 0) {
        const freshIds: string[] = [];
        const seen = new Set<string>();
        for (const id of machineIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const prev = lastMachineSentAt.get(id);
          if (prev === undefined || t - prev >= coalesceMs) freshIds.push(id);
        }
        if (freshIds.length === 0) return false;
        for (const id of freshIds) lastMachineSentAt.set(id, t);
        send({ trigger, machineIds: freshIds }, t);
        return true;
      }
      if (lastUnscopedSentAt !== null && t - lastUnscopedSentAt < coalesceMs) return false;
      lastUnscopedSentAt = t;
      send({ trigger }, t);
      return true;
    },
    foreground() {
      const t = now();
      if (lastAnySentAt !== null && t - lastAnySentAt < foregroundCooldownMs) return false;
      lastUnscopedSentAt = t;
      send({ trigger: "workbench_visible" }, t);
      return true;
    },
    manual() {
      const t = now();
      lastUnscopedSentAt = t;
      send({ trigger: "manual_refresh" }, t);
      return true;
    },
  };
}
