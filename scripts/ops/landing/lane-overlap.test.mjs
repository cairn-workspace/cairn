import assert from 'node:assert/strict';
import { test } from 'node:test';
import { committedDatesQuery, formatOverlap, freshListed, overlaps } from './lane-overlap.mjs';

test('preflight names another lane that changes the same files and is not on main yet', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const fresh = '2026-11-30T10:00:00Z';
  const found = overlaps({
    now,
    ownFiles: ['apps/server/src/services/coordinator/service.ts', 'docs/a.md'],
    landedSubjects: new Set(['feat(x): already landed']),
    heads: [
      {
        ref: 'refs/heads/preflight/m-1/coordinator-direct-edit',
        sha: 'f5e74280f0000000000000000000000000000000',
        files: ['apps/server/src/services/coordinator/service.ts', 'apps/web/src/x.tsx'],
        subjects: ['feat(coordinator): edit small changes directly'],
        date: fresh,
      },
      {
        ref: 'refs/heads/preflight/m-1/landed-lane',
        sha: 'aaaaaaaaa0000000000000000000000000000000',
        files: ['apps/server/src/services/coordinator/service.ts'],
        subjects: ['feat(x): already landed'],
        date: fresh,
      },
      {
        ref: 'refs/heads/preflight/m-2/unrelated',
        sha: 'bbbbbbbbb0000000000000000000000000000000',
        files: ['apps/web/src/y.tsx'],
        subjects: ['fix(web): y'],
        date: fresh,
      },
      {
        ref: 'refs/heads/preflight/m-1/abandoned',
        sha: 'ccccccccc0000000000000000000000000000000',
        files: ['docs/a.md'],
        subjects: ['wip: abandoned five days ago'],
        date: '2026-11-25T10:00:00Z',
      },
    ],
  });
  assert.deepEqual(found, [
    {
      ref: 'refs/heads/preflight/m-1/coordinator-direct-edit',
      sha: 'f5e74280f0000000000000000000000000000000',
      files: ['apps/server/src/services/coordinator/service.ts'],
    },
  ]);
  assert.match(
    formatOverlap(found[0]),
    /preflight\/m-1\/coordinator-direct-edit \(f5e74280f\) also changes apps\/server\/src\/services\/chief\.ts/,
  );
});

test('only preflight heads committed within a day are compared, so stale branches cost no REST call', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const fresh = 'a'.repeat(40);
  const stale = 'b'.repeat(40);
  const unknown = 'c'.repeat(40);
  const listed = [
    [fresh, 'refs/heads/preflight/m/fresh'],
    [stale, 'refs/heads/preflight/m/stale'],
    [unknown, 'refs/heads/preflight/m/unknown'],
  ];
  const dates = new Map([
    [fresh, '2026-11-30T10:00:00Z'],
    [stale, '2026-11-20T10:00:00Z'],
  ]);
  assert.deepEqual(freshListed({ listed, dates, now }), [listed[0]]);
  const query = committedDatesQuery([fresh, stale, 'not-a-sha"; drop']);
  assert.match(query, /h0: object\(oid: "a{40}"\)/);
  assert.match(query, /h1: object\(oid: "b{40}"\)/);
  assert.doesNotMatch(query, /drop/);
});
