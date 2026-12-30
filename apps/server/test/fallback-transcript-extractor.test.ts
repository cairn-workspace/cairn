import type { StreamRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { collectHandoffFacts } from '../src/services/oar/oar-handoff-facts.js';

function makeRecord(
  seq: number,
  sessionId: string,
  kind: 'user' | 'assistant',
  at: number,
  text: string,
): StreamRecord {
  return {
    oarSeq: seq,
    globalSeq: seq,
    sessionId,
    runEpoch: 1,
    kind,
    at,
    payload: { text },
  };
}

function makeLongWorkerRecords(
  sessionId: string,
  count: number,
  bodyChars: number,
): StreamRecord[] {
  const records: StreamRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const kind = i % 2 === 0 ? 'assistant' : 'user';
    records.push(
      makeRecord(
        i + 1,
        sessionId,
        kind,
        1_700_000_000_000 + i * 1_000,
        `entry-${i} ${'x'.repeat(bodyChars)}`,
      ),
    );
  }
  return records;
}

describe('Unified Path 2 fallback transcript extractor (#8576)', () => {
  test('Worker summaryTail uses shared 120KB budget instead of 24KB blind spot and preserves >300-char lines', async () => {
    const records = makeLongWorkerRecords('s-120k', 100, 600);
    const midMarker = `MID-CONSTRAINT-BEYOND-24KB ${'detail '.repeat(60)}TAIL-OF-LONG-LINE-MARKER`;
    records[20] = makeRecord(21, 's-120k', 'user', 1_700_000_020_000, midMarker);
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'PRIMARY-GOAL-ANCHOR migrate worker pipeline' }),
    };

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
      makeRecord(1, 's-secret', 'user', 1_700_000_001_000, `Use token ${leakedToken} only in env`),
      makeRecord(
        2,
        's-secret',
        'assistant',
        1_700_000_002_000,
        `Verified auth with ${leakedToken} <noop />`,
      ),
    ];
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: `Deploy with ${leakedToken}` }),
    };

    const facts = await collectHandoffFacts({ store }, { sessionId: 's-secret' });
    expect(facts.goal).not.toContain(leakedToken);
    expect(facts.stepLines.join('\n')).not.toContain(leakedToken);
    expect(facts.summaryTail ?? '').not.toContain(leakedToken);
    expect(facts.summaryTail ?? '').not.toContain('<noop />');
  });

  test('Worker summaryTail preserves original goal when transcript overflows 120KB', async () => {
    const records = makeLongWorkerRecords('s-overflow', 260, 700);
    records.push(
      makeRecord(261, 's-overflow', 'assistant', 1_700_000_999_000, 'FINAL-OVERFLOW-STEP-MARKER'),
    );
    const store = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'ORIGINAL-GOAL-MUST-SURVIVE-OVERFLOW' }),
    };

    const facts = await collectHandoffFacts({ store }, { sessionId: 's-overflow' });
    const tail = facts.summaryTail ?? '';
    expect(tail.length).toBeLessThanOrEqual(120_000);
    expect(tail).toContain('ORIGINAL-GOAL-MUST-SURVIVE-OVERFLOW');
    expect(tail).toContain('FINAL-OVERFLOW-STEP-MARKER');
  });
});
