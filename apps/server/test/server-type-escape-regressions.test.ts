import { userRecordSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { project, team, todo, user } from '../src/db/schema.js';
import { executeAction } from '../src/runtime/actions/action-registry.js';
import {
  clearSmartPresenceAndHolding,
  isStepHeldBySmartBatch,
  registerHeldWorkerWake,
} from '../src/services/coordinator/holding-updates.js';
import { resolveCoordinatorUser } from '../src/services/coordinator/oar-coordinator-mcp-validation.js';

describe('server type-escape regressions', () => {
  test('resolveCoordinatorUser fallback returns a schema-valid UserRecord', () => {
    const db = openMemoryDb();
    const fallback = resolveCoordinatorUser({ db });
    const parsed = userRecordSchema.safeParse(fallback);
    expect(parsed.success).toBe(true);
    expect(fallback.displayName).toBe('Coordinator');
    expect(fallback.avatarUrl).toBeNull();
  });

  test('archive_project drops held worker updates registered on root db', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(user).values({ id: 'u-arch', displayName: 'Owner' }).run();
    db.insert(team).values({ id: 't-arch', name: 'Team', createdAt: now }).run();
    db.insert(project).values({ id: 'p-arch', teamId: 't-arch', name: 'Proj' }).run();
    db.insert(todo)
      .values({
        id: 'todo-arch-1',
        teamId: 't-arch',
        projectId: 'p-arch',
        seqNum: 1,
        title: 'Build',
        phase: 'building',
        phaseAt: now,
      })
      .run();

    registerHeldWorkerWake(db, {
      threadId: 'th-arch',
      teamId: 't-arch',
      userId: 'u-arch',
      stepId: 'step-arch-1',
      reason: 'active_chat',
      item: {
        todoId: 'todo-arch-1',
        title: 'Build',
        status: 'completed',
        detail: 'Finished',
      },
      delayMs: 60_000,
      now,
    });
    expect(isStepHeldBySmartBatch(db, 'th-arch', 'step-arch-1', now)).toBe(true);

    try {
      executeAction(
        { db, reposDir: '/tmp' },
        {
          id: 'project.archive',
          teamId: 't-arch',
          actor: 'user',
          surface: 'app',
          input: { projectId: 'p-arch' },
        },
      );
      expect(isStepHeldBySmartBatch(db, 'th-arch', 'step-arch-1', now)).toBe(false);
    } finally {
      clearSmartPresenceAndHolding(db);
    }
  });
});
