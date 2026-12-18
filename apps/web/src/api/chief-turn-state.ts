import type { ChiefGetResponse, ChiefThread } from '@cairn/shared';
import type { ChiefStreamItem } from '../fixtures/records.js';

export function isStartingOwnerTurn(input: {
  running: boolean;
  active: ChiefThread | null;
  outage: ChiefGetResponse['outage'];
  eventTurn: boolean;
  stream: readonly ChiefStreamItem[];
}): boolean {
  if (
    !input.running ||
    input.active?.turnRunning !== false ||
    input.active.turnQueue != null ||
    input.active.waitingRerun != null ||
    input.outage != null ||
    input.eventTurn
  ) {
    return false;
  }
  return input.stream.findLast((item) => item.kind !== 'task-card')?.kind === 'user';
}

export function outageMachinesOf(
  outage: ChiefGetResponse['outage'],
  threads: readonly ChiefThread[],
): string[] {
  if (outage?.reason !== 'runner-offline') return [];
  return [
    ...new Set(
      threads.flatMap((thread) =>
        thread.turnQueue?.blocked?.kind === 'machine-offline' && thread.turnQueue.waitingFor != null
          ? [thread.turnQueue.waitingFor.name]
          : [],
      ),
    ),
  ];
}
