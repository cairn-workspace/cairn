import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { bootServer } from './helpers.js';

describe('message composite index for toTodoRecords hook-setup lookup (#5892)', () => {
  test('uses message_conversation_role_created_idx on (conversationId, role, createdAt)', () => {
    const s = bootServer();
    try {
      const planRows = s.db.all<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN SELECT conversationId, content FROM message WHERE conversationId IN ('b1', 'b2') AND role = 'system' AND id LIKE 'hook-setup-%' ORDER BY createdAt DESC`,
      );
      const planText = planRows.map((r) => r.detail).join('\n');
      expect(planText).toContain('message_conversation_role_created_idx');
      expect(planText).toContain('conversationId=? AND role=?');
    } finally {
      s.dispose();
    }
  });
});
