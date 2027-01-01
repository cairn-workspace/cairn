import { describe, expect, test, vi } from 'vitest';
import { collectHandoffFacts } from '../src/runtime/oar/oar-handoff-facts.js';
import { buildWorkerHandoffContinuationBrief } from '../src/runtime/oar/oar-session-handoff.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';

function makeRecords() {
  const records: ReturnType<OarStreamStore['readAll']> = [];
  for (let i = 0; i < 120; i += 1) {
    const kind = i % 2 === 0 ? 'assistant' : 'user';
    records.push({
      globalSeq: i + 1,
      sessionId: 's-long',
      runEpoch: 1,
      oarSeq: i + 1,
      kind,
      at: 1_700_000_000_000 + i * 1_000,
      payload: {
        text: `${kind}-${i} ${'step-detail '.repeat(20)}`,
      },
    });
  }
  // Owner constraint placed before the final 40-record window.
  records[70] = {
    globalSeq: 71,
    sessionId: 's-long',
    runEpoch: 1,
    oarSeq: 71,
    kind: 'user',
    at: 1_700_000_000_070 * 1_000,
    payload: { text: 'Owner constraint: always bind PORT-CONSTRAINT-49152 on the runner.' },
  };
  records.push({
    globalSeq: 121,
    sessionId: 's-long',
    runEpoch: 1,
    oarSeq: 121,
    kind: 'assistant',
    at: 1_700_000_000_200_000,
    payload: { text: 'FINAL-LATEST-PROGRESS-MARKER just finished step 120' },
  });
  records.push({
    globalSeq: 122,
    sessionId: 's-long',
    runEpoch: 1,
    oarSeq: 122,
    kind: 'assistant',
    at: 1_700_000_000_201_000,
    payload: {
      tokens: { input: 50_000, output: 100 },
      context: { tokens: 50_000, contextWindow: 500_000 },
      model: 'antigravity/gemini-3-pro',
    },
  });
  return records;
}

describe('Single summary handoff regressions (behavioral red on parent)', () => {
  test('handoff facts keep newest steps and recent owner constraints instead of 40-record/4K head truncation', async () => {
    const records = makeRecords();
    const store: Pick<OarStreamStore, 'readAll' | 'readSessionMetadata'> = {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'Build the export dashboard' }),
    };

    const facts = await collectHandoffFacts(
      { store },
      { sessionId: 's-long', reason: 'rate_limited' },
    );

    // Existing `stepLines` field must never drop the newest progress line.
    expect(facts.stepLines.join('\n')).toContain('FINAL-LATEST-PROGRESS-MARKER');
    // Rich summary tail carries owner constraints spoken mid-task and exceeds the old 4K cap.
    expect(typeof facts.summaryTail).toBe('string');
    expect(facts.summaryTail?.length ?? 0).toBeGreaterThan(4_000);
    expect(facts.summaryTail ?? '').toContain('PORT-CONSTRAINT-49152');
    expect(facts.summaryTail ?? '').toContain('FINAL-LATEST-PROGRESS-MARKER');
  });

  test('brief assembly calls one summary model channel even below half of a 500K window (no direct tier skip)', async () => {
    const records = makeRecords();
    const store = Object.assign(new OarStreamStore({ db: {} as never, streamsDir: '.' }), {
      readAll: () => records,
      readSessionMetadata: () => ({ prompt: 'Build the export dashboard' }),
    });
    const summarize = vi.fn(async () => 'SUMMARIZED-CONTEXT-BODY preserves port constraint.');

    const res = await buildWorkerHandoffContinuationBrief(
      {
        db: {} as never,
        store,
        teamId: 'team-1',
        summarize,
      },
      {
        sessionId: 's-small',
        runtime: 'antigravity',
        reason: 'rate_limited',
        linkedTodoRow: {
          id: 'todo-1',
          projectId: 'p1',
          spec: 'Build the export dashboard',
          request: null,
          decisions: undefined,
        } as never,
      },
    );

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(res.summaryKind).toBe('native');
    expect(res.brief).toContain('SUMMARIZED-CONTEXT-BODY');
    expect(res.brief).toContain('Original task request:');
    expect(res.brief).toContain('Build the export dashboard');
  });
});
