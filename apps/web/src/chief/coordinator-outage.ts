import type { ChiefOutage } from '@cairn/shared';
import type { QueueWait } from '../fixtures/records.js';

export interface RunnerOfflineCard {
  machineName: string;
  backAt: number | null;
}

export function offlineCardCovers(
  outage: ChiefOutage | null,
  cards: readonly RunnerOfflineCard[],
  outageMachines: readonly string[],
): boolean {
  if (outage?.reason !== 'runner-offline') return false;
  return outageMachines.some((machine) =>
    cards.some((card) => card.backAt === null && card.machineName === machine),
  );
}

export function resolveCoordinatorNotice(
  outage: ChiefOutage | null,
  queueWait: QueueWait | null,
  cards: readonly RunnerOfflineCard[],
  outageMachines: readonly string[] = [],
): { outage: ChiefOutage | null; queueWait: QueueWait | null } {
  if (!offlineCardCovers(outage, cards, outageMachines)) return { outage, queueWait };
  const covered = outageMachines.find((machine) =>
    cards.some((card) => card.backAt === null && card.machineName === machine),
  );
  const waitIsCovered =
    queueWait === null || queueWait.machine === undefined || queueWait.machine === covered;
  return { outage: null, queueWait: waitIsCovered ? null : queueWait };
}
