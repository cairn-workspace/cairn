import type { StreamRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { collectHandoffFacts } from '../src/runtime/oar/oar-handoff-facts.js';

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

    const facts = await collectHandoffFacts(
      { store },
      { sessionId: 's-120k', reason: 'rate_limited' },
    );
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

    const facts = await collectHandoffFacts(
      { store },
      { sessionId: 's-secret', reason: 'rate_limited' },
    );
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

    const facts = await collectHandoffFacts(
      { store },
      { sessionId: 's-overflow', reason: 'rate_limited' },
    );
    const tail = facts.summaryTail ?? '';
    expect(tail.length).toBeLessThanOrEqual(120_000);
    expect(tail).toContain('ORIGINAL-GOAL-MUST-SURVIVE-OVERFLOW');
    expect(tail).toContain('FINAL-OVERFLOW-STEP-MARKER');
  });
});

import {
  extractFallbackTranscript,
  FALLBACK_GOAL_MAX_CHARS,
  FALLBACK_TRANSCRIPT_LINE_MAX_CHARS,
  FALLBACK_TRANSCRIPT_MAX_CHARS,
  sanitizeFallbackTranscriptText,
} from '../src/runtime/conversations/fallback-transcript-extractor.js';

describe('fallback-transcript-extractor direct unit coverage', () => {
  test('sanitizeFallbackTranscriptText strips toolcall lines, noop tags, excess blank lines, and secrets', () => {
    const token = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('');
    const raw = `[toolcall:bash {"cmd":"ls"}]\nHello <noop /> world\n\n\n\nLine 2 ${token}\n[toolcall:read]`;
    const cleaned = sanitizeFallbackTranscriptText(raw);
    expect(cleaned).not.toContain('[toolcall:');
    expect(cleaned).not.toContain('<noop');
    expect(cleaned).not.toContain(token);
    expect(cleaned).not.toContain('\n\n\n');
    expect(cleaned).toContain('Hello  world');
    expect(cleaned).toContain('Line 2');
  });

  test('handles empty input, zero maxChars, maxLineChars=1, and whitespace collapsing', () => {
    expect(FALLBACK_TRANSCRIPT_MAX_CHARS).toBe(120_000);
    expect(FALLBACK_TRANSCRIPT_LINE_MAX_CHARS).toBe(1_200);
    expect(FALLBACK_GOAL_MAX_CHARS).toBe(6_000);

    const empty = extractFallbackTranscript({ lines: ['', '   ', '<noop />'] });
    expect(empty).toEqual({ lines: [], text: '', truncated: false, preservedGoal: null });

    const zeroBudget = extractFallbackTranscript({
      lines: ['alpha', 'beta'],
      maxChars: 0,
      preserveGoalOnOverflow: false,
    });
    expect(zeroBudget).toEqual({ lines: [], text: '', truncated: true, preservedGoal: null });

    const collapsed = extractFallbackTranscript({
      lines: ['  one\n\ttwo   three  '],
      maxLineChars: 10,
      collapseWhitespace: true,
    });
    expect(collapsed.lines).toEqual(['one two t…']);
    expect(collapsed.text).toBe('one two t…');
    expect(collapsed.truncated).toBe(false);
    expect(collapsed.preservedGoal).toBeNull();

    const oneChar = extractFallbackTranscript({
      lines: ['abcdef'],
      maxLineChars: 1,
    });
    expect(oneChar.lines).toEqual(['a']);
  });

  test('selects newest lines within budget, preserves explicit or first-line goal on overflow, and respects preserveGoalOnOverflow=false', () => {
    const noGoalPreserve = extractFallbackTranscript({
      lines: ['first-line-11111', 'second-line-2222', 'third-line-33333'],
      maxChars: 34,
      preserveGoalOnOverflow: false,
    });
    expect(noGoalPreserve.truncated).toBe(true);
    expect(noGoalPreserve.preservedGoal).toBeNull();
    expect(noGoalPreserve.lines).toEqual(['second-line-2222', 'third-line-33333']);

    const withFirstLineGoal = extractFallbackTranscript({
      lines: ['GOAL0', 'middle-line-aaaa', 'middle-line-bbbb', 'latest-line-cccc'],
      maxChars: 30,
      preserveGoalOnOverflow: true,
    });
    expect(withFirstLineGoal.truncated).toBe(true);
    expect(withFirstLineGoal.preservedGoal).toBe('GOAL0');
    expect(withFirstLineGoal.lines[0]).toBe('GOAL0');
    expect(withFirstLineGoal.text).toContain('latest-line-cccc');
    expect(withFirstLineGoal.text.length).toBeLessThanOrEqual(30);

    const alreadyPresentGoal = extractFallbackTranscript({
      lines: ['o'.repeat(90), 'Original goal: keep me'],
      goal: 'keep me',
      maxChars: 100,
      preserveGoalOnOverflow: true,
    });
    expect(alreadyPresentGoal.truncated).toBe(true);
    expect(alreadyPresentGoal.lines).toEqual(['Original goal: keep me']);
    expect(alreadyPresentGoal.preservedGoal).toBe('Original goal: keep me');

    const tinyBudget = extractFallbackTranscript({
      lines: ['first-line-very-long', 'second-line-very-long'],
      maxChars: 8,
      preserveGoalOnOverflow: true,
    });
    expect(tinyBudget.truncated).toBe(true);
    expect(tinyBudget.text.length).toBeLessThanOrEqual(8);
    expect(tinyBudget.preservedGoal).toBe('first-l…');
  });

  test('clips single oversized newest line when it exceeds remaining budget', () => {
    const res = extractFallbackTranscript({
      lines: ['short', 'abcdefghijklmnopqrstuvwxyz'],
      maxChars: 10,
      preserveGoalOnOverflow: false,
    });
    expect(res.truncated).toBe(true);
    expect(res.lines).toEqual(['abcdefghi…']);
  });
});

describe('extractFallbackTranscript and sanitizeFallbackTranscriptText direct invariants', () => {
  test('sanitizeFallbackTranscriptText strips toolcall lines, noop tags, excess blank lines, and secrets', () => {
    const token = ['ghp_', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('');
    const raw = `hello ${token}\n[toolcall:read_file {"path":"a.ts"}]\n<noop />\n\n\n\nworld  `;
    const cleaned = sanitizeFallbackTranscriptText(raw);
    expect(cleaned).not.toContain(token);
    expect(cleaned).not.toContain('[toolcall:');
    expect(cleaned).not.toContain('<noop');
    expect(cleaned).not.toContain('\n\n\n');
    expect(cleaned.startsWith('hello ')).toBe(true);
    expect(cleaned.endsWith('world')).toBe(true);
  });

  test('handles empty input, zero budget, 1-char cap, and whitespace preservation vs collapse', () => {
    expect(extractFallbackTranscript({ lines: [] })).toEqual({
      lines: [],
      text: '',
      truncated: false,
      preservedGoal: null,
    });
    expect(extractFallbackTranscript({ lines: ['alpha', 'beta'], maxChars: 0 })).toEqual({
      lines: [],
      text: '',
      truncated: true,
      preservedGoal: null,
    });
    const oneChar = extractFallbackTranscript({
      lines: ['abcdef'],
      maxChars: 1,
      maxLineChars: 1,
      preserveGoalOnOverflow: false,
    });
    expect(oneChar.lines).toEqual(['a']);
    expect(oneChar.text).toBe('a');
    expect(oneChar.truncated).toBe(false);

    const collapsed = extractFallbackTranscript({
      lines: ['line1\n  line2\tline3'],
      collapseWhitespace: true,
    });
    expect(collapsed.lines).toEqual(['line1 line2 line3']);

    const preserved = extractFallbackTranscript({
      lines: ['line1\nline2'],
      collapseWhitespace: false,
    });
    expect(preserved.lines).toEqual(['line1\nline2']);
    expect(FALLBACK_TRANSCRIPT_MAX_CHARS).toBe(120_000);
    expect(FALLBACK_TRANSCRIPT_LINE_MAX_CHARS).toBe(1_200);
  });

  test('truncates oldest lines, respects preserveGoalOnOverflow, falls back to first line, and handles tight budgets', () => {
    const noGoal = extractFallbackTranscript({
      lines: ['first-line-goal', 'middle-line-12345', 'newest-line-12345'],
      maxChars: 35,
      preserveGoalOnOverflow: false,
    });
    expect(noGoal.truncated).toBe(true);
    expect(noGoal.preservedGoal).toBeNull();
    expect(noGoal.text).toContain('newest-line-12345');
    expect(noGoal.text).not.toContain('first-line-goal');

    const firstFallback = extractFallbackTranscript({
      lines: ['FIRST-ANCHOR', 'middle-filler-aaaaaa', 'middle-filler-bbbbbb', 'LAST-LINE'],
      maxChars: 36,
      preserveGoalOnOverflow: true,
    });
    expect(firstFallback.truncated).toBe(true);
    expect(firstFallback.preservedGoal).toBe('FIRST-ANCHOR');
    expect(firstFallback.lines[0]).toBe('FIRST-ANCHOR');
    expect(firstFallback.text).toContain('LAST-LINE');
    expect(firstFallback.text.length).toBeLessThanOrEqual(36);

    const explicitGoal = extractFallbackTranscript({
      lines: ['a'.repeat(60), 'b'.repeat(60), 'TAIL-KEEP'],
      goal: 'MY-GOAL',
      maxChars: 100,
      preserveGoalOnOverflow: true,
    });
    expect(explicitGoal.truncated).toBe(true);
    expect(explicitGoal.preservedGoal).toBe('Original goal: MY-GOAL');
    expect(explicitGoal.lines[0]).toBe('Original goal: MY-GOAL');
    expect(explicitGoal.text).toContain('TAIL-KEEP');
    expect(explicitGoal.text.length).toBeLessThanOrEqual(100);

    const alreadyInTail = extractFallbackTranscript({
      lines: ['x'.repeat(80), 'Original goal: IN-TAIL', 'tail-end'],
      goal: 'IN-TAIL',
      maxChars: 100,
      preserveGoalOnOverflow: true,
    });
    expect(alreadyInTail.truncated).toBe(true);
    expect(alreadyInTail.lines.filter((l) => l.includes('Original goal: IN-TAIL')).length).toBe(1);

    const ultraTight = extractFallbackTranscript({
      lines: ['first-very-long-line-xxxx', 'second-very-long-line-yyyy'],
      goal: 'G',
      maxChars: 5,
      preserveGoalOnOverflow: true,
    });
    expect(ultraTight.truncated).toBe(true);
    expect(ultraTight.text.length).toBeLessThanOrEqual(5);
  });
});

describe('extractFallbackTranscript boundary and default option contracts', () => {
  test('kills boundary and default-option mutants cleanly', () => {
    const exactLine = extractFallbackTranscript({ lines: ['12345'], maxLineChars: 5 });
    expect(exactLine.lines).toEqual(['12345']);

    const defaultNewline = extractFallbackTranscript({ lines: ['alpha\nbeta'] });
    expect(defaultNewline.lines).toEqual(['alpha\nbeta']);

    const defaultGoalPreserve = extractFallbackTranscript({
      lines: ['a'.repeat(60), 'b'.repeat(60), 'TAIL'],
      goal: 'KEEP-ME',
      maxChars: 100,
    });
    expect(defaultGoalPreserve.truncated).toBe(true);
    expect(defaultGoalPreserve.preservedGoal).toBe('Original goal: KEEP-ME');

    const exactTwo = extractFallbackTranscript({
      lines: ['1234', '5678'],
      maxChars: 9,
      preserveGoalOnOverflow: false,
    });
    expect(exactTwo.lines).toEqual(['1234', '5678']);
    expect(exactTwo.truncated).toBe(false);

    const tightTwo = extractFallbackTranscript({
      lines: ['1234', '5678'],
      maxChars: 8,
      preserveGoalOnOverflow: false,
    });
    expect(tightTwo.lines).toEqual(['5678']);
    expect(tightTwo.truncated).toBe(true);
  });
});
