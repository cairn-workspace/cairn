import { IN_PROGRESS_PHASES, isEndedPhase, type TaskShip } from '@cairn/shared';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  aheadInMergeQueue,
  inLine,
  isMerging,
  type MergeQueueEntry,
  shippingCanProgress,
  waitsInMergeQueue,
} from '../src/services/tasks/merge-queue.js';

const SHIP_STATES = ['queued', 'shipping', 'merged', 'failed', 'conflict', 'canceled'] as const;
const TODO_PHASES = [
  'draft',
  'running',
  'awaiting_input',
  'review',
  'ready_to_merge',
  'done',
  'failed',
  'stopped',
  'canceled',
  'archived',
] as const;
const SESSION_STATUSES = [
  'idle',
  'running',
  'completed',
  'needs_attention',
  'interrupted',
] as const;

const mergeQueueEntryArb: fc.Arbitrary<MergeQueueEntry> = fc.record({
  sessionId: fc.string({ minLength: 1, maxLength: 16 }),
  projectId: fc.constantFrom('proj-a', 'proj-b', 'proj-c'),
  target: fc.constantFrom('main', 'release', 'develop'),
  ship: fc.record({
    state: fc.constantFrom<'queued' | 'shipping'>('queued', 'shipping'),
    at: fc.integer({ min: 0, max: 100_000 }),
    target: fc.constantFrom('main', 'release', 'develop'),
  }),
  machineId: fc.option(fc.constantFrom('m-1', 'm-2'), { nil: null }),
  status: fc.constantFrom(...SESSION_STATUSES),
  todoPhase: fc.constantFrom(...TODO_PHASES),
  archived: fc.boolean(),
});

const uniqueEntriesArb: fc.Arbitrary<MergeQueueEntry[]> = fc
  .array(mergeQueueEntryArb, { minLength: 0, maxLength: 24 })
  .map((entries) => {
    const seen = new Set<string>();
    const out: MergeQueueEntry[] = [];
    for (const entry of entries) {
      if (seen.has(entry.sessionId)) continue;
      seen.add(entry.sessionId);
      out.push(entry);
    }
    return out;
  });

describe('merge-queue property tests', () => {
  test('isMerging accepts only queued and shipping states and never throws on malformed inputs', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            state: fc.oneof(fc.constantFrom(...SHIP_STATES), fc.string()),
            at: fc.integer(),
          }),
        ),
        (raw) => {
          const result = isMerging(raw as TaskShip | null | undefined);
          const expected = raw?.state === 'queued' || raw?.state === 'shipping';
          expect(result).toBe(expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  test('waitsInMergeQueue and shippingCanProgress enforce archived, ended, and dead-status invariants', () => {
    fc.assert(
      fc.property(mergeQueueEntryArb, (entry) => {
        const waits = waitsInMergeQueue(entry.todoPhase, entry.archived);
        const inProgress = (IN_PROGRESS_PHASES as readonly string[]).includes(entry.todoPhase);
        expect(waits).toBe(!entry.archived && !inProgress);

        const progresses = shippingCanProgress(entry);
        const deadStatus = entry.status === 'needs_attention' || entry.status === 'interrupted';
        expect(progresses).toBe(!entry.archived && !isEndedPhase(entry.todoPhase) && !deadStatus);

        const active = inLine(entry);
        if (entry.archived) expect(active).toBe(false);
        expect(active).toBe(entry.ship.state === 'shipping' ? progresses : waits);
      }),
      { numRuns: 300 },
    );
  });

  test('aheadInMergeQueue is bounded, permutation-invariant, and isolates projects, targets, and inactive entries', () => {
    fc.assert(
      fc.property(
        uniqueEntriesArb,
        fc.string({ minLength: 1, maxLength: 16 }),
        (entries, probeId) => {
          const self = entries.find((e) => e.sessionId === probeId);
          const count = aheadInMergeQueue(entries, probeId);

          if (self?.ship.state !== 'queued') {
            expect(count).toBeNull();
            return;
          }

          expect(count).not.toBeNull();
          expect(count as number).toBeGreaterThanOrEqual(0);
          expect(count as number).toBeLessThan(entries.length);

          const reversed = [...entries].reverse();
          expect(aheadInMergeQueue(reversed, probeId)).toBe(count);

          const unrelated: MergeQueueEntry = {
            ...self,
            sessionId: `${probeId}-other-proj`,
            projectId: `${self.projectId}-isolated`,
            ship: { state: 'shipping', at: 0, target: self.target },
            status: 'running',
            todoPhase: 'ready_to_merge',
            archived: false,
          };
          expect(aheadInMergeQueue([...entries, unrelated], probeId)).toBe(count);

          const archivedBlocker: MergeQueueEntry = {
            ...self,
            sessionId: `${probeId}-archived`,
            ship: { state: 'shipping', at: 0, target: self.target },
            status: 'running',
            todoPhase: 'ready_to_merge',
            archived: true,
          };
          expect(aheadInMergeQueue([...entries, archivedBlocker], probeId)).toBe(count);
        },
      ),
      { numRuns: 250 },
    );
  });

  test('aheadInMergeQueue orders shipping ahead of queued and preserves strict FIFO timestamp monotonicity', () => {
    fc.assert(
      fc.property(
        uniqueEntriesArb,
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 50_000 }),
        (base, t1, delta) => {
          const earlier: MergeQueueEntry = {
            sessionId: '__fifo_earlier__',
            projectId: 'proj-fifo',
            target: 'main',
            ship: { state: 'queued', at: t1, target: 'main' },
            machineId: 'm-1',
            status: 'idle',
            todoPhase: 'ready_to_merge',
            archived: false,
          };
          const later: MergeQueueEntry = {
            ...earlier,
            sessionId: '__fifo_later__',
            ship: { state: 'queued', at: t1 + delta, target: 'main' },
          };
          const shipping: MergeQueueEntry = {
            ...earlier,
            sessionId: '__fifo_shipping__',
            ship: { state: 'shipping', at: t1 + delta + 10_000, target: 'main' },
            status: 'running',
          };

          const filtered = base.filter(
            (e) =>
              e.sessionId !== earlier.sessionId &&
              e.sessionId !== later.sessionId &&
              e.sessionId !== shipping.sessionId,
          );
          const withoutShip = [...filtered, earlier, later];
          const withShip = [...withoutShip, shipping];

          const aheadEarlier = aheadInMergeQueue(withoutShip, earlier.sessionId);
          const aheadLater = aheadInMergeQueue(withoutShip, later.sessionId);
          expect(aheadEarlier).not.toBeNull();
          expect(aheadLater).not.toBeNull();
          expect(aheadEarlier as number).toBeLessThan(aheadLater as number);

          expect(aheadInMergeQueue(withShip, earlier.sessionId)).toBe((aheadEarlier as number) + 1);
          expect(aheadInMergeQueue(withShip, later.sessionId)).toBe((aheadLater as number) + 1);
          expect(aheadInMergeQueue(withShip, shipping.sessionId)).toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });
});
