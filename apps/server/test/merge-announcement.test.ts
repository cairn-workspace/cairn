import { CHIEF_NOTICE_KIND, chiefIdFormat } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import type { ConversationStreamHub } from '../src/services/events.js';
import {
  announceMergeStepOutcome,
  mergeAnnouncementCopy,
} from '../src/services/merge-announcement.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('merge-announcement service', () => {
  test('mergeAnnouncementCopy maps every merge outcome kind to the expected copy key and vars', () => {
    expect(mergeAnnouncementCopy('Ship fix', { kind: 'landed' })).toEqual({
      key: 'merge_landed_notice',
      vars: { task: 'Ship fix' },
    });
    expect(mergeAnnouncementCopy('Ship fix', { kind: 'unconfirmed' })).toEqual({
      key: 'merge_unconfirmed_notice',
      vars: { task: 'Ship fix' },
    });
    expect(mergeAnnouncementCopy('Ship fix', { kind: 'stopped' })).toEqual({
      key: 'merge_stopped_notice',
      vars: { task: 'Ship fix' },
    });
    expect(mergeAnnouncementCopy('Ship fix', { kind: 'failed', detail: 'conflict' })).toEqual({
      key: 'merge_failed_notice',
      vars: { task: 'Ship fix', detail: 'conflict' },
    });
  });

  test('announceMergeStepOutcome guards missing build/chief/thread, inserts once, and publishes idempotently', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const publishMessage = vi.fn();
    const convHub = { publishMessage } as unknown as ConversationStreamHub;
    const deps = { db: s.db, user: { id: s.user.id }, convHub };

    const projectId = newRecordId();
    const todoId = newRecordId();
    const buildId = newRecordId();
    s.db
      .insert(projectTable)
      .values({ id: projectId, name: 'merge-proj', teamId: s.team.id })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Merge PR #42',
        spec: '',
        phaseAt: Date.now(),
        seqNum: 1,
      })
      .run();
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        createdAt: Date.now(),
      })
      .run();

    announceMergeStepOutcome(deps, {
      stepId: 'step-missing-build',
      buildId: 'nonexistent-build',
      outcome: { kind: 'landed' },
    });
    expect(publishMessage).not.toHaveBeenCalled();

    announceMergeStepOutcome(deps, {
      stepId: 'step-no-chief',
      buildId,
      outcome: { kind: 'landed' },
    });
    expect(publishMessage).not.toHaveBeenCalled();

    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const now = Date.now();
    s.db
      .insert(chiefTable)
      .values({
        id: chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        createdAt: now,
      })
      .run();

    announceMergeStepOutcome(deps, {
      stepId: 'step-no-thread',
      buildId,
      outcome: { kind: 'landed' },
    });
    expect(publishMessage).not.toHaveBeenCalled();

    const threadId = `chief-${newRecordId()}`;
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Main coordinator thread',
        sessionId: newRecordId(),
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    announceMergeStepOutcome(deps, {
      stepId: 'step-1',
      buildId,
      outcome: { kind: 'failed', detail: 'CI failed' },
    });

    const rows = s.db
      .select()
      .from(chiefMessageTable)
      .where(eq(chiefMessageTable.threadId, threadId))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(`merge-outcome-step-1-${threadId}`);
    expect(rows[0]?.role).toBe('system');
    expect(rows[0]?.projectId).toBe(projectId);
    expect(JSON.parse(String(rows[0]?.content ?? '{}'))).toEqual({
      kind: CHIEF_NOTICE_KIND,
      message: '',
      provenance: `merge:${todoId}`,
      copy: {
        key: 'merge_failed_notice',
        vars: { task: 'Merge PR #42', detail: 'CI failed' },
      },
    });
    expect(publishMessage).toHaveBeenCalledTimes(1);
    expect(publishMessage).toHaveBeenCalledWith(
      threadId,
      expect.objectContaining({ id: `merge-outcome-step-1-${threadId}` }),
    );

    announceMergeStepOutcome(deps, {
      stepId: 'step-1',
      buildId,
      outcome: { kind: 'failed', detail: 'CI failed' },
    });
    expect(publishMessage).toHaveBeenCalledTimes(1);
  });
});
