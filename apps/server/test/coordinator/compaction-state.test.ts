import { COMPACTION_ROW_KIND, type CompactionSummary } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import {
  compactionMarkerOf,
  saveCompactionSummary,
} from '../../src/services/conversations/compaction-state.js';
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
