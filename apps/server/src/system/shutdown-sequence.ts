import type { Db } from '../db/client.js';
import { clearSmartPresenceAndHolding } from '../services/coordinator/holding-updates.js';

export const SHUTDOWN_DEADLINE_MS = 3_000;

export const SHUTDOWN_TURN_DRAIN_MS = 10 * 60_000;

export interface ShutdownStep {
  run: () => Promise<unknown>;
  deadlineMs?: number;
}

function bounded(step: ShutdownStep, fallbackMs = SHUTDOWN_DEADLINE_MS): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, step.deadlineMs ?? fallbackMs);
    timer.unref?.();
    void Promise.resolve()
      .then(step.run)
      .catch(() => undefined)
      .then(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

export async function runShutdownSteps(
  concurrent: readonly ShutdownStep[],
  final?: ShutdownStep,
): Promise<void> {
  await Promise.all(concurrent.map((step) => bounded(step)));
  if (final !== undefined) await bounded(final);
}

export function clearShutdownHoldingState(db: Db): void {
  clearSmartPresenceAndHolding(db);
}
