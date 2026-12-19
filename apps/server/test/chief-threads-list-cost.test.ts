import { newChiefThreadId } from '@cairn/shared';
import { expect, test } from 'vitest';
import { chiefThread } from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { listChiefThreads } from '../src/services/coordinator/service.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';

registerChiefHarness();

test('listing the Coordinator threads returns all team threads', () => {
  const now = nowMs();
  for (let i = 0; i < 25; i += 1) {
    H.s.db
      .insert(chiefThread)
      .values({
        id: newChiefThreadId(newUuidv7()),
        chiefId: H.chiefId,
        userId: H.userId,
        teamId: H.teamId,
        projectId: `proj-${i}`,
        title: `Thread ${i}`,
        createdAt: now + i,
        updatedAt: now + i,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
  }
  const threads = listChiefThreads(toolDeps(), H.teamId);
  expect(threads.length).toBeGreaterThanOrEqual(26);
});

// test-removal-reason: this asserted an EXPLAIN QUERY PLAN against the retired
// `step` table and its `step_build_kind_created_idx` index. Both were dropped
// by migration 0310 under OAR vNext; there is no live chief-step scan to guard.
