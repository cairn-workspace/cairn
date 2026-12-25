import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findRetiredWords } from './retired-words-gate.mjs';

test('a line that brings a retired word back is named with the word to use', () => {
  const found = findRetiredWords('apps/nsh/App.tsx', 'const a = 1;\nlabel="添加执行机"');
  assert.equal(found.length, 1);
  assert.match(found[0], /^apps\/nsh\/App\.tsx:2 .*电脑/);
});

test('the current word passes', () => {
  assert.deepEqual(findRetiredWords('apps/nsh/App.tsx', 'label="添加电脑"'), []);
});
