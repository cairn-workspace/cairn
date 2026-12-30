import { describe, expect, test } from 'vitest';
import { collectHandoffFacts } from '../src/services/oar/oar-handoff-facts.js';
import type { OarStreamStore } from '../src/services/oar/oar-stream-store.js';

function makeLongWorkerRecords(count: number, bodyChars: number) {
  const records: Array<{ id: string; kind: string; at: number; payload: Record<string, unknown> }> =
    [];
  for (let i = 0; i < count; i += 1) {
    const kind = i % 2 === 0 ? 'assistant' : 'user';
    records.push({
      id: `r-${i}`,
      kind,
      at: 1_700_000_000_000 + i * 1_000,
      payload: {
        text: `entry-${i} ${'x'.repeat(bodyChars)}`,
      },
    });
  }
  return records;
}

describe('Unified Path 2 fallback transcript extractor (#8576)', () => {
  test('Worker summaryTail uses shared 120KB budget instead of 24KB blind spot and preserves >300-char lines', async () => {
    const records = makeLongWorkerRecords(100, 600);
    const midMarker = `MID-CONSTRAINT-BEYOND-24KB ${'detail '.repeat(60)}TAIL-OF-LONG-LINE-MARKER`;
    records[20] = {
      id: 'r-mid',
      kind: 'user',
      at: 1_700_000_020_000,
      payload: { text: midMarker },
    };
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'PRIMARY-GOAL-ANCHOR migrate worker pipeline' }),
    } as unknown as OarStreamStore;

    const facts = await collectHandoffFacts({ store }, { sessionId: 's-120k' });
    const tail = facts.summaryTail ?? '';
    expect(tail.length).toBeGreaterThan(24_000);
    expect(tail.length).toBeLessThanOrEqual(120_000);
    expect(tail).toContain('MID-CONSTRAINT-BEYOND-24KB');
    expect(tail).toContain('TAIL-OF-LONG-LINE-MARKER');
  });

  test('Worker handoff facts redact secrets in goal, stepLines, and summaryTail', async () => {
    const leakedToken = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('');
    const records = [
      {
        id: 'r-1',
        kind: 'user',
        at: 1_700_000_001_000,
        payload: { text: `Use token ${leakedToken} only in env` },
      },
      {
        id: 'r-2',
        kind: 'assistant',
        at: 1_700_000_002_000,
        payload: { text: `Verified auth with ${leakedToken} <noop />` },
      },
    ];
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: `Deploy with ${leakedToken}` }),
    } as unknown as OarStreamStore;

    const facts = await collectHandoffFacts({ store }, { sessionId: 's-secret' });
    expect(facts.goal).not.toContain(leakedToken);
    expect(facts.stepLines.join('\n')).not.toContain(leakedToken);
    expect(facts.summaryTail ?? '').not.toContain(leakedToken);
    expect(facts.summaryTail ?? '').not.toContain('<noop />');
  });

  test('Worker summaryTail preserves original goal when transcript overflows 120KB', async () => {
    const records = makeLongWorkerRecords(260, 700);
    records.push({
      id: 'r-final',
      kind: 'assistant',
      at: 1_700_000_999_000,
      payload: { text: 'FINAL-OVERFLOW-STEP-MARKER' },
    });
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'ORIGINAL-GOAL-MUST-SURVIVE-OVERFLOW' }),
    } as unknown as OarStreamStore;

    const facts = await collectHandoffFacts({ store }, { sessionId: 's-overflow' });
    const tail = facts.summaryTail ?? '';
    expect(tail.length).toBeLessThanOrEqual(120_000);
    expect(tail).toContain('ORIGINAL-GOAL-MUST-SURVIVE-OVERFLOW');
    expect(tail).toContain('FINAL-OVERFLOW-STEP-MARKER');
  });
});
