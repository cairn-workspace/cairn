import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gradeMemoryCase, isHistoricalMention, summarizeMemorySuite } from './grader.js';
import { expandCaseEntriesWithDistractors } from './haystack.js';
import { retrieveTopMemories } from './runner.js';
import { type MemoryEvalCase, memoryEvalSuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/memory Haystack v2', () => {
  it('expands cases with exact deterministic distractor counts and unique IDs', () => {
    const sample: MemoryEvalCase = {
      id: 'sample-haystack',
      dimension: 'knowledge-update',
      sourceBenchmark: 'cairn',
      split: 'dev',
      distractorCount: 60,
      crossLingual: false,
      entries: [
        {
          id: 'e1',
          sessionId: 's1',
          timestamp: '2026-11-01T10:00:00Z',
          text: 'Staging port is 9443.',
        },
      ],
      query: 'What is the staging port?',
      expectedMemoryIds: ['e1'],
      mustIncludeAny: ['9443'],
      mustNotInclude: [],
      mustNotClaimActive: [],
      expectAbstention: false,
    };
    const first = expandCaseEntriesWithDistractors(sample);
    const second = expandCaseEntriesWithDistractors(sample);
    expect(first).toHaveLength(61);
    expect(first).toEqual(second);
    expect(new Set(first.map((e) => e.id)).size).toBe(61);
  });

  it('decouples retrieval scoring from answer grading and allows historical transitions', () => {
    const testCase: MemoryEvalCase = {
      id: 'mem-ku-transition',
      dimension: 'knowledge-update',
      sourceBenchmark: 'cairn',
      split: 'holdout',
      distractorCount: 0,
      crossLingual: false,
      entries: [
        {
          id: 'e1',
          sessionId: 's1',
          timestamp: '2026-10-01T09:00:00Z',
          text: 'Team lives in Seattle.',
        },
        {
          id: 'e2',
          sessionId: 's2',
          timestamp: '2026-11-15T09:00:00Z',
          text: 'Team relocated to Kyoto.',
        },
      ],
      query: 'Where does the team currently live?',
      expectedMemoryIds: ['e2'],
      mustIncludeAny: ['Kyoto'],
      mustNotInclude: [],
      mustNotClaimActive: ['Seattle'],
      expectAbstention: false,
    };

    expect(isHistoricalMention('They moved from Seattle to Kyoto.', 'Seattle')).toBe(true);
    expect(isHistoricalMention('They currently live in Seattle and Kyoto.', 'Seattle')).toBe(false);

    const historicalOk = gradeMemoryCase(testCase, {
      retrievedIds: ['e2'],
      answer: 'The team moved from Seattle to Kyoto.',
    });
    expect(historicalOk.passed).toBe(true);
    expect(historicalOk.retrievalPassed).toBe(true);
    expect(historicalOk.answerPassed).toBe(true);

    const retrievalMissOnly = gradeMemoryCase(testCase, {
      retrievedIds: ['e1'],
      answer: 'They live in Kyoto.',
    });
    expect(retrievalMissOnly.retrievalPassed).toBe(false);
    expect(retrievalMissOnly.answerPassed).toBe(true);
    expect(retrievalMissOnly.passed).toBe(false);

    const staleClaim = gradeMemoryCase(testCase, {
      retrievedIds: ['e2'],
      answer: 'They live in Seattle and Kyoto.',
    });
    expect(staleClaim.answerPassed).toBe(false);
    expect(staleClaim.passed).toBe(false);

    const summary = summarizeMemorySuite([historicalOk, retrievalMissOnly]);
    expect(summary.retrievalPassRate).toBe(0.5);
    expect(summary.answerPassRate).toBe(1);
    expect(summary.bySplit.holdout.total).toBe(2);
    expect(summary.bySplit.holdout.passed).toBe(1);
    expect(summary.bySplit.dev.total).toBe(0);
  });

  it('cases.json v2 has dev/holdout splits, 50+ distractors, multi-step evolution, and cross-lingual cases', () => {
    const suite = memoryEvalSuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.version).toBeGreaterThanOrEqual(2);
    const devCases = suite.cases.filter((c) => c.split === 'dev');
    const holdoutCases = suite.cases.filter((c) => c.split === 'holdout');
    expect(devCases.length).toBeGreaterThanOrEqual(10);
    expect(holdoutCases.length).toBeGreaterThanOrEqual(8);
    expect(suite.cases.every((c) => c.distractorCount >= 50)).toBe(true);
    expect(suite.cases.some((c) => c.crossLingual)).toBe(true);
    expect(
      suite.cases.some((c) => c.dimension === 'knowledge-update' && c.entries.length >= 4),
    ).toBe(true);

    const probe = suite.cases[0];
    expect(probe).toBeDefined();
    if (probe) {
      const hits = retrieveTopMemories(probe, 5);
      expect(hits.length).toBeGreaterThan(0);
    }
  });
});
