import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReleaseNotesMatch, normalizeNotes } from './verify-release-notes-smoke.mjs';

test('normalizeNotes trims surrounding whitespace and normalizes CRLF', () => {
  assert.equal(normalizeNotes('  # Release\r\n\r\n- Fix A  \r\n'), '# Release\n\n- Fix A');
});

test('assertReleaseNotesMatch fails when latest.json notes are missing or empty', () => {
  assert.throws(
    () =>
      assertReleaseNotesMatch({
        manifestNotes: '',
        releaseBody: '# Cairn Preview 0.1.9300\n\n- Fix A',
        tag: 'nsh-preview',
      }),
    /empty|missing/i,
  );
  assert.throws(
    () =>
      assertReleaseNotesMatch({
        manifestNotes: '   \n\t  ',
        releaseBody: '# Cairn Preview 0.1.9300\n\n- Fix A',
        tag: 'nsh-preview',
      }),
    /empty|missing/i,
  );
});

test('assertReleaseNotesMatch fails when latest.json notes diverge from GitHub Release body', () => {
  assert.throws(
    () =>
      assertReleaseNotesMatch({
        manifestNotes: 'Cairn Preview 0.1.9300: 0 updates',
        releaseBody: '# Cairn Preview 0.1.9300\n\n- Real change (#6692)',
        tag: 'nsh-preview',
      }),
    /mismatch|match/i,
  );
});

test('assertReleaseNotesMatch passes when non-empty latest.json notes match GitHub Release body', () => {
  const body = '# Cairn Preview 0.1.9300\n\n## English\n- Add governance loop (#6692)\n';
  const result = assertReleaseNotesMatch({
    manifestNotes: `${body.replaceAll('\n', '\r\n')}  `,
    releaseBody: body,
    tag: 'nsh-preview',
  });
  assert.equal(result.ok, true);
  assert.equal(result.tag, 'nsh-preview');
  assert.ok(result.notesLength > 0);
});
