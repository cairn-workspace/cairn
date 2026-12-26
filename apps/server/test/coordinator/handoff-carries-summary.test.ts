import { COMPACTION_ROW_KIND, type CompactionSummary } from '@cairn/shared';
import { expect, test } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import {
  compactionMarkerId,
  saveCompactionSummary,
} from '../../src/services/conversations/compaction-state.js';
import { buildColdStartHandoff } from '../../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { H, registerChiefHarness } from '../chief-harness.js';

registerChiefHarness();

const START = 1_900_000_000_000;

function compacted(key: string, at: number, summary: Partial<CompactionSummary> | null) {
  const id = compactionMarkerId(H.threadId, key);
  H.s.db
    .insert(chiefMessage)
    .values({
      id,
      threadId: H.threadId,
      role: 'system',
      content: JSON.stringify({
        kind: COMPACTION_ROW_KIND,
        firstKept: key,
        entries: 1,
        boundaryAt: null,
      }),
      createdAt: at,
    })
    .run();
  if (summary === null) return;
  saveCompactionSummary(H.s.db, H.threadId, id, {
    lead: '',
    decisions: [],
    tasks: [],
    pending: [],
    narrative: [],
    clues: [],
    source: 'model',
    generatedAt: at,
    ...summary,
  });
}

const handoff = () => buildColdStartHandoff(H.s.db, H.teamId, H.threadId) ?? '';

test('the next model gets every written summary, oldest first, before the recent messages', () => {
  compacted('one', START, {
    decisions: ['The button is peacock blue'],
    clues: ['`apps/nsh/src/Button.tsx`'],
  });
  compacted('two', START + 10, {
    pending: ['Pick a font'],
    tasks: [{ todoId: 'todo-7', title: 'Draw the icon', note: 'half done' }],
  });
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'after',
      threadId: H.threadId,
      role: 'user',
      content: JSON.stringify('and now the font'),
      createdAt: START + 20,
    })
    .run();
  const text = handoff();
  const order = [
    'The button is peacock blue',
    '`apps/nsh/src/Button.tsx`',
    'Pick a font',
    'half done',
    'and now the font',
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(text).toContain('todo:todo-7');
});

test('too many summaries lose the oldest ones, never the newest', () => {
  for (let i = 1; i <= 12; i += 1) {
    compacted(`n${i}`, START + i, { lead: `part-${i}. ${'x'.repeat(900)}` });
  }
  expect(handoff()).toContain('part-12.');
  expect(handoff()).not.toContain('part-1.');
});

test('a compaction without a written summary adds nothing', () => {
  compacted('empty', START, null);
  expect(handoff()).not.toContain('Summary of the earlier conversation');
});
