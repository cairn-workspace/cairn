import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { messageThreadAsUser } from '../src/services/tasks/thread-message.js';
import { bootServer, insertMachine } from './helpers.js';

const SRC = join(import.meta.dirname, '..', 'src', 'services');

describe('a second rework is not held behind a research task', () => {
  test('the stuck-research trigger is gone and a rework follow-up reaches the worker', async () => {
    expect(existsSync(join(SRC, 'research-stuck.ts'))).toBe(false);
    expect(existsSync(join(SRC, 'research-trigger.ts'))).toBe(false);

    const s = bootServer();
    const machineId = insertMachine(s, { name: 'rework-runner' });
    const runnerEvents: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      runnerEvents.push(event);
    });
    try {
      s.db
        .insert(projectTable)
        .values({ id: 'proj-rework', teamId: s.team.id, name: 'Rework' })
        .run();
      s.db
        .insert(todoTable)
        .values({
          id: 'todo-rework',
          teamId: s.team.id,
          projectId: 'proj-rework',
          title: 'Rework target',
          phase: 'done',
          phaseAt: 1,
          seqNum: 1,
          latestBuildId: 'build-rework',
        })
        .run();
      s.db
        .insert(buildTable)
        .values({
          id: 'build-rework',
          todoId: 'todo-rework',
          withPlan: false,
          triggerSource: 'user',
          createdAt: 1,
        })
        .run();

      await expect(
        messageThreadAsUser(s.svc, s.team.id, 'todo-rework', {
          content: 'the export still drops rows',
          clientMessageId: 'rework-1',
        }),
      ).resolves.toMatchObject({ delivered: 'new-turn' });
      expect(runnerEvents).toEqual([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: 'build-rework',
          prompt: expect.stringContaining('the export still drops rows'),
        }),
      ]);

      expect(
        s.db.select().from(todoTable).where(eq(todoTable.sourceKind, 'research-stuck')).all(),
      ).toEqual([]);
    } finally {
      release();
      s.dispose();
    }
  });
});
