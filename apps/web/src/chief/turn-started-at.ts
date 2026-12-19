import type { ChiefThread } from '@cairn/shared';
import type { ChiefStreamItem } from '../fixtures/records.js';

export function resolveChiefTurnStartedAt(
  activeRun: ChiefThread['activeRun'] | undefined,
  collected: {
    readonly items: readonly ChiefStreamItem[];
    readonly itemsAt: readonly (number | undefined)[];
  } | null,
): number | undefined {
  const claimedAt =
    typeof activeRun === 'object' &&
    activeRun !== null &&
    'claimedAt' in activeRun &&
    typeof activeRun.claimedAt === 'number' &&
    Number.isFinite(activeRun.claimedAt)
      ? activeRun.claimedAt
      : undefined;
  if (claimedAt !== undefined) return claimedAt;
  if (collected === null) return undefined;

  const lastUser = collected.items.findLastIndex(
    (item) => item.kind === 'user' && item.pending !== 'queued' && item.pending !== 'held',
  );
  if (lastUser < 0) return undefined;

  const lastUserSettled = collected.items
    .slice(lastUser + 1)
    .some((item) => item.kind !== 'user' && item.kind !== 'thinking');
  return lastUserSettled ? undefined : collected.itemsAt[lastUser];
}
