import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  ISSUE_FIELDS_MARKER,
  missingIssueFields,
  reconcileIssueNote,
} from './issue-fields-gate.mjs';

const priority = (name) => ({ issue_field_name: 'Priority', single_select_option: { name } });
const complete = { type: { name: 'Bug' }, issue_field_values: [priority('P3')] };

function issueWithComments() {
  const comments = [{ id: 1, body: 'a comment from a person' }];
  const check = (issue) =>
    reconcileIssueNote({
      issue,
      comments: [...comments],
      createComment: (body) => comments.push({ id: 2, body }),
      updateComment: (id, body) => {
        comments.find((comment) => comment.id === id).body = body;
      },
      deleteComment: (id) =>
        comments.splice(
          comments.findIndex((comment) => comment.id === id),
          1,
        ),
    });
  return { comments, check };
}

test('an issue needs a type and a Priority, and labels do not count', () => {
  assert.deepEqual(missingIssueFields(complete), []);
  assert.equal(missingIssueFields({ type: null, issue_field_values: [] }).length, 2);
  assert.match(missingIssueFields({ ...complete, type: null })[0], /^type/);
  const effortOnly = { issue_field_name: 'Effort', single_select_option: { name: 'High' } };
  assert.match(
    missingIssueFields({
      ...complete,
      issue_field_values: [effortOnly],
      labels: [{ name: 'p1' }],
    })[0],
    /^Priority/,
  );
});

test('the note is written once, follows what is missing, and goes when nothing is', () => {
  const { comments, check } = issueWithComments();
  const bare = { type: null, issue_field_values: [] };
  assert.equal(check(bare), 'created');
  assert.equal(check(bare), 'unchanged');
  assert.equal(comments.length, 2);
  assert.equal(check({ ...bare, type: { name: 'Task' } }), 'updated');
  assert.ok(comments[1].body.startsWith(ISSUE_FIELDS_MARKER));
  assert.doesNotMatch(comments[1].body, /no type/);
  assert.equal(check(complete), 'deleted');
  assert.deepEqual(
    comments.map((comment) => comment.id),
    [1],
  );
  assert.equal(check(complete), 'complete');
});

test('the workflow runs when an issue opens and when a type or field changes', () => {
  const workflow = readFileSync(
    resolve(import.meta.dirname, '../../.github/workflows/issue-fields.yml'),
    'utf8',
  );
  assert.match(workflow, /types: \[opened, reopened, typed, untyped, field_added, field_removed\]/);
});

test('relay-managed user-feedback issues never get type or Priority nag notes', () => {
  assert.deepEqual(missingIssueFields({ labels: [{ name: 'user-feedback' }] }), []);
  assert.deepEqual(missingIssueFields({ labels: ['user-feedback'] }), []);
  const { comments, check } = issueWithComments();
  assert.equal(
    check({ type: null, issue_field_values: [], labels: ['user-feedback'] }),
    'complete',
  );
  assert.equal(comments.length, 1);
});
