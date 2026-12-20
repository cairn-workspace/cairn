import { artifactKindOf } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { groupMade, madeGroupOf, matchesMadeQuery } from '../src/board/made-groups.js';

const file = (fileName: string, updatedAt: number) => ({
  fileName,
  kind: artifactKindOf(fileName),
  updatedAt,
});

describe('groupMade', () => {
  it('groups delivered files by kind in a fixed order, newest first inside each', () => {
    const groups = groupMade(
      [
        file('old-notes.md', 1),
        file('report.pdf', 4),
        file('flow.mmd', 5),
        file('new-notes.md', 9),
        file('board.excalidraw', 3),
        file('acceptance.html', 7),
      ],
      10,
    );
    expect(groups.map((g) => [g.key, g.items.map((i) => i.fileName)])).toEqual([
      ['document', ['new-notes.md', 'report.pdf', 'old-notes.md']],
      ['page', ['acceptance.html']],
      ['diagram', ['flow.mmd']],
      ['whiteboard', ['board.excalidraw']],
    ]);
  });

  it('moves every kind to one last Earlier group from the seventh calendar day back', () => {
    const now = Date.UTC(2026, 8, 24, 1, 0);
    const groups = groupMade(
      [
        file('six-days.md', Date.UTC(2026, 8, 17, 16, 30)),
        file('seven-days.html', Date.UTC(2026, 8, 17, 15, 30)),
        file('today.png', now - 60_000),
      ],
      now,
    );
    expect(groups.map((g) => [g.key, g.items.map((i) => i.fileName)])).toEqual([
      ['document', ['six-days.md']],
      ['image', ['today.png']],
      ['earlier', ['seven-days.html']],
    ]);
  });
});

describe('matchesMadeQuery', () => {
  it('matches any field case-insensitively and everything for a blank query', () => {
    const fields = ['send-flicker-report.html', 'Fix send flicker', 'cairn', '网页'];
    expect(matchesMadeQuery(fields, 'FLICKER')).toBe(true);
    expect(matchesMadeQuery(fields, '网页')).toBe(true);
    expect(matchesMadeQuery(fields, 'zzz')).toBe(false);
    expect(matchesMadeQuery([...fields, undefined], '   ')).toBe(true);
  });

  it('labels Word and PDF files as documents', () => {
    expect(madeGroupOf({ kind: artifactKindOf('brief.docx') })).toBe('document');
    expect(madeGroupOf({ kind: artifactKindOf('brief.pdf') })).toBe('document');
  });
});
