import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build as buildTable, plan as planTable, todo } from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { planDocumentDiff } from '../src/services/tasks/documents.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

describe('rejection loop plan v2 + unified diff (r5 section 4 / 02 section 4.2)', () => {
  test('documents/{id}/diff = plan.md file-level unified diff (v1->v2 + hunk header)', async () => {
    const todoId = newRecordId();
    H.s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'plan diff',
        phase: 'planning',
        phaseAt: nowMs(),
        seqNum: 1,
      })
      .run();
    const buildId = newUuidv7();
    const now = nowMs();
    H.s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId,
        withPlan: true,
        triggerSource: 'user',
        createdAt: now,
      })
      .run();
    const v1 = ['# 方案', '', 'Context: 后缀用「·r3-lifecycle」。', 'Changes: 改 README。'].join(
      '\n',
    );
    const v2 = [
      '# 方案',
      '',
      'Context: 后缀用「·静态演示页」，不重复项目名。',
      'Changes: 改 README。',
    ].join('\n');
    const id1 = newRecordId();
    const id2 = newRecordId();
    H.s.db
      .insert(planTable)
      .values({ id: id1, buildId, version: 1, content: v1, createdAt: now })
      .run();
    H.s.db
      .insert(planTable)
      .values({ id: id2, buildId, version: 2, content: v2, createdAt: now })
      .run();
    H.s.db.update(buildTable).set({ planDocId: id2 }).where(eq(buildTable.id, buildId)).run();

    const diff = planDocumentDiff(H.s.db, H.s.team.id, id2);
    expect(diff.fromVersion).toBe(1);
    expect(diff.toVersion).toBe(2);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]!.path).toBe('plan.md');
    expect(diff.files[0]!.hunks[0]!.header).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@$/);
    const lines = diff.files[0]!.hunks[0]!.lines;
    expect(lines.some((l) => l.startsWith('-') && l.includes('r3-lifecycle'))).toBe(true);
    expect(lines.some((l) => l.startsWith('+') && l.includes('静态演示页'))).toBe(true);
    expect(diff.files[0]!.additions).toBeGreaterThanOrEqual(1);
    expect(diff.files[0]!.deletions).toBeGreaterThanOrEqual(1);
  });
});
