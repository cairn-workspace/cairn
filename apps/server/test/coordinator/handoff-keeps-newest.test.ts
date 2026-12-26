import { expect, test } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import { buildHandoffSummaryForThread } from '../../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { H, registerChiefHarness } from '../chief-harness.js';

registerChiefHarness();

function write(rows: readonly { role: 'user' | 'assistant'; content: unknown }[], at: number) {
  H.s.db
    .insert(chiefMessage)
    .values(
      rows.map((row, index) => ({
        id: `handoff-${at}-${index}`,
        threadId: H.threadId,
        role: row.role,
        content: JSON.stringify(row.content),
        createdAt: at,
      })),
    )
    .run();
}

const START = 1_900_000_000_000;

test('a long conversation hands over its newest messages and drops the oldest', () => {
  write(
    Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `message-${i + 1}. ${'x'.repeat(1100)}`,
    })),
    START,
  );
  const summary = buildHandoffSummaryForThread(H.s.db, H.threadId) ?? '';
  expect(summary).toContain('message-12.');
  expect(summary).not.toContain('message-1.');
  expect(summary.indexOf('message-11.')).toBeLessThan(summary.indexOf('message-12.'));
});

test('tool calls after the last message do not push the conversation out', () => {
  write([{ role: 'user', content: 'keep the blue button' }], START);
  write(
    Array.from({ length: 130 }, (_, i) => ({
      role: 'assistant' as const,
      content: { kind: 'toolcall', call: { name: `read-${i}`, arguments: {} } },
    })),
    START + 1,
  );
  expect(buildHandoffSummaryForThread(H.s.db, H.threadId)).toContain('keep the blue button');
});
