import assert from 'node:assert/strict';
import test from 'node:test';
import { isRelativeImportRelocationOnlyDiff } from './import-relocation-diff.mjs';

test('accepts single-line to multi-line wrapped relative import relocation', () => {
  const diff = [
    '@@ -29,0 +30,4 @@',
    '+import {',
    '+  evaluatePresenceRouting,',
    '+  type PresenceRoutingDecision,',
    "+} from '../../runtime/tasks/thread-presence.js';",
    '@@ -47 +50,0 @@',
    "-import { evaluatePresenceRouting, type PresenceRoutingDecision } from '../tasks/thread-presence.js';",
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(diff), true);
});

test('accepts multi-line to single-line unwrapped relative import relocation', () => {
  const diff = [
    '@@ -10,4 +10,1 @@',
    '-import {',
    '-  foo,',
    '-  bar,',
    "-} from '../../services/tasks/foo.js';",
    "+import { foo, bar } from './foo.js';",
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(diff), true);
});

test('accepts reordered multi-line relative import relocation', () => {
  const diff = [
    '@@ -1,4 +1,4 @@',
    '+import {',
    '+  a,',
    '+  b as c,',
    "+} from '../runtime/x.js';",
    '@@ -20,4 +20,0 @@',
    '-import {',
    '-  a,',
    '-  b as c,',
    "-} from '../services/x.js';",
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(diff), true);
});

test('rejects added binding, non-relative specifier, or non-import line in wrapped diff', () => {
  const addedBinding = [
    '@@ -1 +1,4 @@',
    "-import { a } from '../old/a.js';",
    '+import {',
    '+  a,',
    '+  b,',
    "+} from '../new/a.js';",
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(addedBinding), false);

  const nonRelative = [
    '@@ -1 +1,3 @@',
    "-import { a } from '../old/a.js';",
    '+import {',
    '+  a,',
    "+} from '@cairn/shared';",
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(nonRelative), false);

  const injectedCode = [
    '@@ -1 +1,4 @@',
    "-import { a } from '../old/a.js';",
    '+import {',
    '+  a,',
    "+} from '../new/a.js';",
    '+const x = 1;',
  ].join('\n');
  assert.equal(isRelativeImportRelocationOnlyDiff(injectedCode), false);
});
