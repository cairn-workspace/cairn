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
 * Decides when an account surface asks the runners for fresh quotas. It owns no timer.
 * Opening a surface asks once per machine within `coalesceMs`; a request for all machines covers each of them.
 * Window focus asks only when nothing was asked for `foregroundCooldownMs`. The refresh button always asks.
 * A failed request keeps the last known bars.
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
  const NEVER = Number.NEGATIVE_INFINITY;
  const sentTo = new Map<string, number>();
  let allSentAt = NEVER;
  let lastSentAt = NEVER;

  const send = (body: QuotaEnsureBody) => {
    lastSentAt = now();
    if (body.machineIds) for (const id of body.machineIds) sentTo.set(id, lastSentAt);
    else allSentAt = lastSentAt;
    void options.post(body).catch(() => undefined);
  };
  const isRecent = (at: number) => now() - at < coalesceMs;

  return {
    open(trigger, machineIds) {
      if (isRecent(allSentAt)) return false;
      if (!machineIds?.length) {
        send({ trigger });
        return true;
      }
      const due = machineIds.filter((id) => !isRecent(sentTo.get(id) ?? NEVER));
      if (due.length === 0) return false;
      send({ trigger, machineIds: due });
      return true;
    },
    foreground() {
      if (now() - lastSentAt < foregroundCooldownMs) return false;
      send({ trigger: "workbench_visible" });
      return true;
    },
    manual() {
      send({ trigger: "manual_refresh" });
      return true;
    },
  };
}
