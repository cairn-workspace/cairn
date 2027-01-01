import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildCreateIssueInput,
  parseIssueCreateArgs,
  validateIssueCreateInput,
} from '../ops/landing/issue-create.mjs';
import {
  ISSUE_FIELDS_MARKER,
  missingIssueFields,
  RELAY_FEEDBACK_BOT_LOGIN,
  reconcileIssueNote,
} from './issue-fields-gate.mjs';

const priority = (name) => ({ issue_field_name: 'Priority', single_select_option: { name } });
const complete = {
  state: 'open',
  type: { name: 'Bug' },
  issue_field_values: [priority('P3')],
  user: { login: 'xiechimon' },
};

function issueHarness() {
  const comments = [{ id: 1, body: 'a comment from a person' }];
  const actions = [];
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
      closeIssue: () => actions.push('close'),
      reopenIssue: () => actions.push('reopen'),
    });
  return { comments, actions, check };
}

test('an issue needs native type and Priority, and labels do not count', () => {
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

test('open issue missing fields stays open with reminder comment and clears it once fields are set', () => {
  const { comments, actions, check } = issueHarness();
  const bare = { state: 'open', type: null, issue_field_values: [], user: { login: 'xiechimon' } };
  assert.equal(check(bare), 'created');
  assert.deepEqual(actions, []);
  assert.equal(comments.length, 2);
  assert.ok(comments[1].body.startsWith(ISSUE_FIELDS_MARKER));
  assert.doesNotMatch(comments[1].body, /automatically closed/i);
  assert.equal(check(bare), 'unchanged');

  assert.equal(check({ ...bare, type: { name: 'Task' } }), 'updated');
  assert.doesNotMatch(comments[1].body, /type \(Bug, Feature or Task\)/);
  assert.deepEqual(actions, []);

  assert.equal(check(complete), 'deleted');
  assert.deepEqual(actions, []);
  assert.deepEqual(
    comments.map((comment) => comment.id),
    [1],
  );
  assert.equal(check(complete), 'complete');
});

test('previously auto-closed issue with gate marker reopens once fields are set', () => {
  const { comments, actions, check } = issueHarness();
  comments.push({ id: 2, body: `${ISSUE_FIELDS_MARKER}\nlegacy note` });
  assert.equal(check({ ...complete, state: 'closed', state_reason: 'not_planned' }), 'reopened');
  assert.deepEqual(actions, ['reopen']);
  assert.deepEqual(
    comments.map((comment) => comment.id),
    [1],
  );
});

test('normally closed issue without a gate marker is never reopened', () => {
  const { comments, actions, check } = issueHarness();
  assert.equal(
    check({ ...complete, state: 'closed', state_reason: 'not_planned' }),
    'skipped-closed',
  );
  assert.deepEqual(actions, []);
  assert.equal(comments.length, 1);
});

test('only relay bot user-feedback issues without ready-for-agent are exempt', () => {
  const botRelay = {
    state: 'open',
    type: null,
    issue_field_values: [],
    labels: [{ name: 'user-feedback' }],
    user: { login: RELAY_FEEDBACK_BOT_LOGIN },
  };
  assert.deepEqual(missingIssueFields(botRelay), []);

  const botWithReady = { ...botRelay, labels: ['user-feedback', 'ready-for-agent'] };
  assert.equal(missingIssueFields(botWithReady).length, 2);

  const humanSpoof = {
    ...botRelay,
    labels: ['user-feedback', 'ready-for-agent'],
    user: { login: 'xiechimon' },
  };
  assert.equal(missingIssueFields(humanSpoof).length, 2);
  const { comments, actions, check } = issueHarness();
  assert.equal(check(humanSpoof), 'created');
  assert.deepEqual(actions, []);
  assert.equal(comments.length, 2);
});

test('workflow listens to field and label changes and delegates exemption to issue-fields-gate.mjs', () => {
  const workflow = readFileSync(
    resolve(import.meta.dirname, '../../.github/workflows/issue-fields.yml'),
    'utf8',
  );
  assert.match(
    workflow,
    /types: \[opened, reopened, typed, untyped, field_added, field_removed, labeled, unlabeled\]/,
  );
  assert.doesNotMatch(workflow, /!contains\(github\.event\.issue\.labels/);
  assert.doesNotMatch(workflow, /github\.event\.issue\.state == 'open'/);
});

test('issue-create CLI enforces required type and priority before building atomic GraphQL payload', () => {
  assert.throws(
    () => validateIssueCreateInput({ title: 'x', type: 'Bug', priority: '' }),
    /--priority/,
  );
  const input = parseIssueCreateArgs([
    '--title',
    'fix(ci): hard gate',
    '--type',
    'Task',
    '--priority',
    'P0',
  ]);
  const payload = buildCreateIssueInput({
    input,
    metadata: {
      repositoryId: 'R_1',
      issueTypes: [{ id: 'IT_task', name: 'Task' }],
      issueFields: [{ id: 'IF_prio', name: 'Priority', options: [{ id: 'OPT_P0', name: 'P0' }] }],
      labels: [],
    },
    bodyText: 'body',
  });
  assert.deepEqual(payload.issueFields, [{ fieldId: 'IF_prio', singleSelectOptionId: 'OPT_P0' }]);
  assert.equal(payload.issueTypeId, 'IT_task');
});
