import { describe, expect, test } from 'vitest';
import {
  ACTIVE_WORKER_SLOT_STATUSES,
  ENDED_OAR_SESSION_STATUSES,
  INPUT_ACCEPTING_OAR_WORKER_STATUSES,
  isEndedOarSessionStatus,
  isNonEndedOarSessionStatus,
  LIVE_OR_WARM_OAR_SESSION_STATUSES,
  NON_ENDED_OAR_SESSION_STATUSES,
  OAR_SESSION_STATUS_VALUES,
  oarSessionStatusSchema,
  STOPPED_PARENT_OAR_STATUSES,
  TURN_RUNNING_OAR_SESSION_STATUSES,
  WAITING_FOR_RUNNER_OAR_STATUSES,
  WAITING_HOLD_OAR_STATUSES,
} from '../src/protocol/stream.js';

describe('OarSessionStatus semantic groups', () => {
  test('OAR_SESSION_STATUS_VALUES matches oarSessionStatusSchema.options', () => {
    expect([...OAR_SESSION_STATUS_VALUES]).toEqual([...oarSessionStatusSchema.options]);
  });

  test('ENDED and NON_ENDED partition all OarSessionStatus values disjointly', () => {
    const ended = new Set<string>(ENDED_OAR_SESSION_STATUSES);
    const nonEnded = new Set<string>(NON_ENDED_OAR_SESSION_STATUSES);
    const all = new Set<string>(OAR_SESSION_STATUS_VALUES);
    for (const status of ended) expect(nonEnded.has(status)).toBe(false);
    expect(new Set<string>([...ended, ...nonEnded])).toEqual(all);
    expect(ended.size + nonEnded.size).toBe(all.size);
  });

  test('predicates partition all statuses and reject ghost values', () => {
    for (const status of OAR_SESSION_STATUS_VALUES) {
      expect(isEndedOarSessionStatus(status)).toBe(
        (ENDED_OAR_SESSION_STATUSES as readonly string[]).includes(status),
      );
      expect(isNonEndedOarSessionStatus(status)).toBe(
        (NON_ENDED_OAR_SESSION_STATUSES as readonly string[]).includes(status),
      );
      expect(isEndedOarSessionStatus(status) !== isNonEndedOarSessionStatus(status)).toBe(true);
    }
    expect(isEndedOarSessionStatus('running')).toBe(false);
    expect(isNonEndedOarSessionStatus('running')).toBe(false);
  });

  test('every semantic group is a duplicate-free subset of OAR_SESSION_STATUS_VALUES', () => {
    const all = new Set<string>(OAR_SESSION_STATUS_VALUES);
    for (const group of [
      ENDED_OAR_SESSION_STATUSES,
      NON_ENDED_OAR_SESSION_STATUSES,
      ACTIVE_WORKER_SLOT_STATUSES,
      INPUT_ACCEPTING_OAR_WORKER_STATUSES,
      TURN_RUNNING_OAR_SESSION_STATUSES,
      LIVE_OR_WARM_OAR_SESSION_STATUSES,
      WAITING_FOR_RUNNER_OAR_STATUSES,
      WAITING_HOLD_OAR_STATUSES,
      STOPPED_PARENT_OAR_STATUSES,
    ]) {
      expect(new Set<string>(group).size).toBe(group.length);
      for (const status of group) expect(all.has(status)).toBe(true);
    }
  });
});
