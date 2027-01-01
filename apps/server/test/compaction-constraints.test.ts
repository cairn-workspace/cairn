import { describe, expect, it } from 'vitest';
import {
  clipSummaryText,
  isConstraintLine,
  selectDeterministicSummaryLines,
} from '../src/runtime/conversations/compaction-constraints.js';

describe('compaction-constraints', () => {
  it('collapses whitespace and clips with ellipsis when exceeding max', () => {
    expect(clipSummaryText('  hello   world  ', 20)).toBe('hello world');
    expect(clipSummaryText('abcdef', 5)).toBe('abcd…');
  });

  it('detects English and Chinese constraint lines and ignores plain chatter', () => {
    expect(isConstraintLine('Bind server on port 8080')).toBe(true);
    expect(isConstraintLine('Deadline is 2027-01-15')).toBe(true);
    expect(isConstraintLine('Never touch apps/server/src/index.ts')).toBe(true);
    expect(isConstraintLine('严禁修改主仓路径')).toBe(true);
    expect(isConstraintLine('sounds good thanks')).toBe(false);
  });

  it('selects opening, constraint, and tail lines with case-insensitive deduplication', () => {
    const res = selectDeterministicSummaryLines({
      userLines: [
        'Initial goal',
        'Must keep port 8080',
        'MUST KEEP PORT 8080',
        'filler one',
        'latest user note',
      ],
      assistantLines: [
        'Switched to strict mode',
        'plain reply 1',
        'plain reply 2',
        'plain reply 3',
        'plain reply 4',
        'plain reply 5',
      ],
    });
    expect(res.narrative.map((n) => n.label)).toEqual([
      '要点 1',
      '要点 2',
      '要点 3',
      '要点 4',
      '要点 5',
    ]);
    expect(res.narrative.map((n) => n.text)).toEqual([
      'Initial goal',
      'Must keep port 8080',
      'Switched to strict mode',
      'filler one',
      'latest user note',
    ]);
    expect(res.decisions).toEqual([
      'Switched to strict mode',
      'plain reply 2',
      'plain reply 3',
      'plain reply 4',
      'plain reply 5',
    ]);
  });
});
