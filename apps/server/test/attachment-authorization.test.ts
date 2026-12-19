import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { project as projectTable, todo as todoTable } from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import {
  addUserMessageAttachmentGrants,
  attachmentIdsInUserText,
  normalizeAttachmentIdRef,
} from '../src/services/conversations/attachment-authorization.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('attachment-authorization', () => {
  test('normalizeAttachmentIdRef strips leading/team slash (including index 0) and non-leading extension', () => {
    expect(normalizeAttachmentIdRef('  team-1/att-abc.png  ')).toBe('att-abc');
    expect(normalizeAttachmentIdRef('/att-leading.txt')).toBe('att-leading');
    expect(normalizeAttachmentIdRef('.hidden')).toBe('.hidden');
    expect(normalizeAttachmentIdRef('plain-id')).toBe('plain-id');
  });

  test('attachmentIdsInUserText filters by teamId, handles bare refs, and deduplicates', () => {
    const text = [
      'See [spec](attachment:team-a/att-3.pdf) and bare attachment:att-4 and attachment:att-4.',
      '![img](attachment:team-a/att-1.png)',
      '![img-dup](attachment:team-a/att-1.png)',
      '![other-team](attachment:team-b/att-2.png)',
      'Ignore other bare-team [x](attachment:team-b/att-5.txt).',
    ].join('\n');

    expect(attachmentIdsInUserText(text, 'team-a')).toEqual(['att-1', 'att-3', 'att-4']);
    expect(attachmentIdsInUserText('no attachments here', 'team-a')).toEqual([]);
  });

  test('addUserMessageAttachmentGrants grants new IDs, skips empty/missing/duplicate grants', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const projectId = newRecordId();
    const todoId = newRecordId();
    s.db.insert(projectTable).values({ id: projectId, name: 'authz', teamId: s.team.id }).run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'authz target',
        spec: 'spec',
        phaseAt: Date.now(),
        seqNum: 1,
        userMessageAttachmentIds: ['existing-1'],
      })
      .run();

    addUserMessageAttachmentGrants(s.db, todoId, s.team.id, 'plain message without attachments');
    addUserMessageAttachmentGrants(
      s.db,
      'missing-todo',
      s.team.id,
      `attachment:${s.team.id}/att-new.png`,
    );
    addUserMessageAttachmentGrants(
      s.db,
      todoId,
      s.team.id,
      `attachment:${s.team.id}/existing-1.png`,
    );

    const beforeNew = s.db
      .select({ ids: todoTable.userMessageAttachmentIds })
      .from(todoTable)
      .where(eq(todoTable.id, todoId))
      .get();
    expect(beforeNew?.ids).toEqual(['existing-1']);

    addUserMessageAttachmentGrants(
      s.db,
      todoId,
      s.team.id,
      `attachment:${s.team.id}/existing-1.png and attachment:att-new`,
    );

    const afterNew = s.db
      .select({ ids: todoTable.userMessageAttachmentIds })
      .from(todoTable)
      .where(eq(todoTable.id, todoId))
      .get();
    expect(afterNew?.ids).toEqual(['existing-1', 'att-new']);
  });
});
