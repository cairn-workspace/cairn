import { WAKE_PROMPT_PREFIX } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  actionSubscriber,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  schedule,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { executeAction } from '../src/runtime/actions/action-registry.js';
import { compactionStateBlock } from '../src/runtime/conversations/compaction-state.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { steerChiefMessage } from '../src/runtime/coordinator/coordinator-turns.js';
import {
  classifyBatchItemsFromDb,
  formatHeldUpdatesSummary,
} from '../src/runtime/coordinator/holding-updates-summary.js';
import { getChiefEnvelope } from '../src/runtime/coordinator/status.js';
import { appendChiefWatch } from '../src/runtime/coordinator/watch-store.js';
import { createTodo, setTodoArchived, setTodoPhase } from '../src/runtime/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

function seedChiefAndThread(srv: Awaited<ReturnType<typeof bootServer>>) {
  const now = nowMs();
  const chiefId = ensureChief({ db: srv.db, user: srv.user } as never, srv.team.id).id;
  const threadId = `thread-8043-${now}`;
  srv.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: srv.team.id,
      chiefId,
      userId: srv.user.id,
      sessionId: `coord-8043-${now}`,
      sessionOpenedAt: now,
      title: 'Chief',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { chiefId, threadId };
}

describe('the summary of held updates', () => {
  test('says which task needs the owner, and not one that waits for its own watch', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app, 'Alpha');
      const deps = { db: srv.db, hub: srv.hub, reposDir: srv.reposDir, user: srv.user };
      const { chiefId, threadId } = seedChiefAndThread(srv);
      const add = (title: string, phase: 'building' | 'waiting_merge' | 'needs_input') => {
        const id = createTodo(deps, {
          teamId: srv.team.id,
          projectId,
          title,
          spec: '',
          createdBy: srv.user.id,
          ownerId: srv.user.id,
        }).id;
        setTodoPhase(deps, id, 'queued');
        setTodoPhase(deps, id, 'building');
        if (phase !== 'building') setTodoPhase(deps, id, phase);
        const row = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
        appendChiefWatch({ db: srv.db }, row, {
          todo: { id, projectId, seqNum: 1, title, phase },
          projectName: 'Alpha',
          threadId,
        });
        return id;
      };
      const answered = add('Answered', 'building');
      const merging = add('Merging by itself', 'waiting_merge');
      const ready = add('Ready to merge', 'waiting_merge');
      const asks = add('Asks', 'needs_input');
      srv.db
        .insert(schedule)
        .values({
          id: 'pr-watch',
          teamId: srv.team.id,
          projectId,
          todoId: merging,
          kind: 'cron',
          cron: '0 * * * *',
          tz: 'UTC',
          createdBy: srv.user.id,
          enabled: true,
          nextRunAt: nowMs() + 60_000,
          createdAt: nowMs(),
        })
        .run();

      const items = classifyBatchItemsFromDb(srv.db, threadId, [
        { todoId: merging, title: 'Merging by itself', status: 'completed' },
      ]);
      const summary = formatHeldUpdatesSummary({ reason: 'concurrent_batch', items });
      expect(summary).toContain(`[Answered](todo:${answered}): still working`);
      expect(summary).toContain(`[Merging by itself](todo:${merging}): still working`);
      expect(summary).toContain(`[Ready to merge](todo:${ready}): needs the owner`);
      expect(summary).toContain(`[Asks](todo:${asks}): needs the owner`);
      expect(summary).toContain('needs_you=2');
    } finally {
      srv.dispose();
    }
  });
});

describe('issue #8043 regressions', () => {
  test('archiving/closing tasks and archiving projects clear chief.watches and read paths filter stale watches', async () => {
    const srv = await bootServer();
    try {
      const p1 = await postProject(srv.app, 'Alpha');
      const p2 = await postProject(srv.app, 'Beta');
      const todoDeps = { db: srv.db, hub: srv.hub, reposDir: srv.reposDir, user: srv.user };
      const tArchive = createTodo(todoDeps, {
        teamId: srv.team.id,
        projectId: p1,
        title: 'Archive me',
        spec: '',
        createdBy: srv.user.id,
        ownerId: srv.user.id,
      }).id;
      const tClose = createTodo(todoDeps, {
        teamId: srv.team.id,
        projectId: p1,
        title: 'Close me',
        spec: '',
        createdBy: srv.user.id,
        ownerId: srv.user.id,
      }).id;
      const tProjArchive = createTodo(todoDeps, {
        teamId: srv.team.id,
        projectId: p2,
        title: 'In archived project',
        spec: '',
        createdBy: srv.user.id,
        ownerId: srv.user.id,
      }).id;
      const tActive = createTodo(todoDeps, {
        teamId: srv.team.id,
        projectId: p1,
        title: 'Stay active',
        spec: '',
        createdBy: srv.user.id,
        ownerId: srv.user.id,
      }).id;

      const { chiefId, threadId } = seedChiefAndThread(srv);

      for (const [id, projectId, seqNum, title, projectName] of [
        [tArchive, p1, 1, 'Archive me', 'Alpha'],
        [tClose, p1, 2, 'Close me', 'Alpha'],
        [tProjArchive, p2, 3, 'In archived project', 'Beta'],
        [tActive, p1, 4, 'Stay active', 'Alpha'],
      ] as const) {
        const fresh = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
        appendChiefWatch({ db: srv.db }, fresh, {
          todo: { id, projectId, seqNum, title, phase: 'building' },
          projectName,
          threadId,
        });
      }

      setTodoArchived(todoDeps, tArchive, true);
      setTodoPhase(todoDeps, tClose, 'closed');
      executeAction(
        { db: srv.db, reposDir: srv.reposDir, hub: srv.hub },
        {
          id: 'project.archive',
          input: { projectId: p2 },
          actor: 'user',
          surface: 'app',
          teamId: srv.team.id,
        },
      );

      const afterClear = srv.db.select().from(chief).where(eq(chief.id, chiefId)).get()!;
      expect(afterClear.watches.map((w) => w.todoId)).toEqual([tActive]);

      const staleWatch = {
        todoId: tArchive,
        projectId: p1,
        seqNum: 1,
        title: 'Archive me',
        projectName: 'Alpha',
        phase: 'building' as const,
        reason: 'dispatch',
        createdAt: nowMs(),
        threadId,
        threadTitle: 'Chief',
      };
      srv.db
        .update(chief)
        .set({ watches: [...afterClear.watches, staleWatch] })
        .where(eq(chief.id, chiefId))
        .run();

      const status = getChiefEnvelope(
        {
          db: srv.db,
          hub: srv.hub,
          reposDir: srv.reposDir,
          dataDir: srv.dataDir,
          user: srv.user,
        } as never,
        srv.team.id,
      );
      expect(status.watches.map((w: { todoId: string }) => w.todoId)).toEqual([tActive]);

      const batch = classifyBatchItemsFromDb(srv.db, threadId, []);
      expect(batch.map((item) => item.todoId)).not.toContain(tArchive);

      const compact = compactionStateBlock(srv.db, { teamId: srv.team.id, threadId });
      expect(compact ?? '').not.toContain('Archive me');
    } finally {
      srv.dispose();
    }
  });

  test('steerChiefMessage does not steer user follow-up into a restricted mail turn', async () => {
    const srv = await bootServer();
    try {
      const { threadId } = seedChiefAndThread(srv);
      const now = nowMs();

      srv.db
        .insert(coordinatorInput)
        .values({
          id: 'step-mail-8043',
          threadId,
          stepId: 'step-mail-8043',
          kind: 'initial',
          state: 'pending',
          attempt: 1,
          content: `${WAKE_PROMPT_PREFIX}mail] provenance=mail:msg-1\nIncoming email content`,
          ownerMessageIds: [],
          createdAt: now,
        })
        .run();
      srv.db
        .update(chiefThread)
        .set({ activeRun: { phase: 'chief', stepId: 'step-mail-8043', startedAt: now } })
        .where(eq(chiefThread.id, threadId))
        .run();

      const userMsgId = 'user-msg-8043';
      srv.db
        .insert(chiefMessage)
        .values({
          id: userMsgId,
          threadId,
          role: 'user',
          origin: 'user',
          content: { text: 'Please create a task for me' },
          createdAt: now + 10,
        })
        .run();
      srv.db
        .insert(coordinatorInput)
        .values({
          id: 'step-user-8043',
          threadId,
          stepId: 'step-user-8043',
          kind: 'initial',
          state: 'pending',
          attempt: 1,
          content: 'Please create a task for me',
          ownerMessageIds: [userMsgId],
          createdAt: now + 10,
        })
        .run();

      const res = steerChiefMessage(
        { db: srv.db, convHub: srv.convHub },
        srv.team.id,
        threadId,
        userMsgId,
        'steer',
      );
      expect(res.steered).toBe(false);
    } finally {
      srv.dispose();
    }
  });

  test('approval card groups extra parameters under one Parameters header without > prefixes and respects subscribe: false', async () => {
    const srv = await bootServer();
    try {
      const { threadId } = seedChiefAndThread(srv);
      const entry = {
        id: 'connector.slack.post',
        inputSchema: z.unknown(),
        outputSchema: z.object({ authorized: z.literal(true) }).strict(),
        scope: 'team',
        class: 'submit',
        standingGrant: false,
        inverse: null,
        surfaces: ['coordinator'],
        targetOf: () => 'slack:post',
      } as NonNullable<Parameters<typeof executeAction>[1]['registry']>[number];
      const result = executeAction(
        { db: srv.db, reposDir: srv.reposDir, locale: 'en' },
        {
          id: entry.id,
          input: {
            to: '#general',
            body: 'Line A\nLine B',
            channel_type: 'public',
            priority: 'high',
          },
          actor: 'coordinator',
          surface: 'coordinator',
          teamId: srv.team.id,
          threadId,
          subscribe: false,
          registry: [entry],
        },
      );
      expect(result.status).toBe('pending');
      if (result.status !== 'pending') return;

      const subs = srv.db
        .select()
        .from(actionSubscriber)
        .where(eq(actionSubscriber.proposalId, result.proposalId))
        .all();
      expect(subs).toHaveLength(0);

      const msgs = srv.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, threadId))
        .all();
      const cardText = msgs.map((m) => String(m.content)).join('\n');
      expect(cardText).not.toContain('> Line A');
      expect(cardText).toContain('  Line A\\n  Line B');
      const paramMatches = cardText.match(/Parameters:/g) ?? [];
      expect(paramMatches).toHaveLength(1);
    } finally {
      srv.dispose();
    }
  });
});
