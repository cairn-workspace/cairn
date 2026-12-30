import { ASK_USER_QUESTION_KIND, COMPACTION_ROW_KIND, type CompactionSummary } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import {
  compactionMarkerOf,
  compactionStateBlock,
  saveCompactionSummary,
} from '../../src/runtime/conversations/compaction-state.js';
import { H, registerChiefHarness } from '../chief-harness.js';

registerChiefHarness();

const BASE = 1_700_000_000_000;

const SAMPLE_SUMMARY: CompactionSummary = {
  lead: '压缩摘要概览',
  decisions: ['结论一'],
  tasks: [],
  pending: [],
  narrative: [],
  clues: [],
  source: 'model',
  generatedAt: BASE,
};

test('compactionMarkerOf parses JSON strings and plain objects while preserving optional summary', () => {
  const withoutSummary = compactionMarkerOf(
    JSON.stringify({
      kind: COMPACTION_ROW_KIND,
      firstKept: '10',
      entries: 3,
      boundaryAt: null,
    }),
  );
  expect(withoutSummary).toEqual({
    firstKept: '10',
    entries: 3,
    boundaryAt: null,
  });
  expect(withoutSummary !== null && 'summary' in withoutSummary).toBe(false);

  const withSummary = compactionMarkerOf({
    kind: COMPACTION_ROW_KIND,
    firstKept: '20',
    entries: 5,
    boundaryAt: BASE,
    summary: SAMPLE_SUMMARY,
  });
  expect(withSummary).toEqual({
    firstKept: '20',
    entries: 5,
    boundaryAt: BASE,
    summary: SAMPLE_SUMMARY,
  });

  const withReason = compactionMarkerOf({
    kind: COMPACTION_ROW_KIND,
    firstKept: '21',
    entries: 1,
    boundaryAt: BASE,
    reason: 'model_change',
  });
  expect(withReason).toEqual({
    firstKept: '21',
    entries: 1,
    boundaryAt: BASE,
    reason: 'model_change',
  });

  expect(compactionMarkerOf(null)).toBeNull();
  expect(compactionMarkerOf('{')).toBeNull();
  expect(compactionMarkerOf({ kind: 'other' })).toBeNull();
});

test('saveCompactionSummary updates valid marker rows and rejects missing or non-marker rows', () => {
  expect(saveCompactionSummary(H.s.db, H.threadId, 'missing-marker', SAMPLE_SUMMARY)).toBe(false);

  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'plain-user-row',
        threadId: H.threadId,
        role: 'user',
        content: '普通消息',
        createdAt: BASE,
      },
      {
        id: 'valid-marker-row',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '30',
          entries: 8,
          boundaryAt: null,
        }),
        createdAt: BASE + 10,
      },
    ])
    .run();

  expect(saveCompactionSummary(H.s.db, H.threadId, 'plain-user-row', SAMPLE_SUMMARY)).toBe(false);
  expect(saveCompactionSummary(H.s.db, H.threadId, 'valid-marker-row', SAMPLE_SUMMARY)).toBe(true);

  const saved = H.s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, 'valid-marker-row'))
    .get();
  expect(compactionMarkerOf(saved?.content)?.summary).toEqual(SAMPLE_SUMMARY);
});

test('compactionStateBlock annotates pending merge cards, includes pending normal questions, and skips non-pending cards', () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'merge-card-pending',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'merge-card-pending',
          status: 'pending',
          questions: [{ header: 'Merge', question: 'Merge to main?', options: [] }],
          answers: null,
          merge: { sessionId: 'worker-sess-merge-1', headSha: 'abcdef1234567890', option: 'Merge' },
        }),
        createdAt: BASE + 30,
      },
      {
        id: 'normal-card-pending',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'normal-card-pending',
          status: 'pending',
          questions: [{ header: 'Color', question: 'Pick color?', options: [] }],
          answers: null,
        }),
        createdAt: BASE + 20,
      },
      {
        id: 'answered-card',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'answered-card',
          status: 'answered',
          questions: [{ header: 'Done', question: 'Already done?', options: [] }],
          answers: [{ header: 'Done', text: 'yes' }],
        }),
        createdAt: BASE + 10,
      },
    ])
    .run();

  const block = compactionStateBlock(H.s.db, { teamId: H.teamId, threadId: H.threadId });
  expect(block).not.toBeNull();
  expect(block).toContain(
    '"Merge" Merge to main? (merge confirmation open, sessionId=worker-sess-merge-1, commit abcdef1)',
  );
  expect(block).toContain('"Color" Pick color?');
  expect(block).not.toContain('Pick color? (merge confirmation open');
  expect(block).not.toContain('Already done?');
});
