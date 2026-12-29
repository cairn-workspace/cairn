import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCreateIssueInput,
  parseIssueCreateArgs,
  validateIssueCreateInput,
} from './issue-create.mjs';

const metadata = {
  repositoryId: 'R_1',
  issueTypes: [
    { id: 'IT_bug', name: 'Bug' },
    { id: 'IT_feature', name: 'Feature' },
    { id: 'IT_task', name: 'Task' },
  ],
  labels: [{ id: 'LA_ready', name: 'ready-for-agent' }],
  issueFields: [
    {
      id: 'IF_prio',
      name: 'Priority',
      options: [
        { id: 'OPT_P0', name: 'P0' },
        { id: 'OPT_P1', name: 'P1' },
        { id: 'OPT_P2', name: 'P2' },
        { id: 'OPT_P3', name: 'P3' },
      ],
    },
  ],
  parentIssueId: 'I_parent',
};

test('validateIssueCreateInput refuses missing or invalid title, type, or priority', () => {
  assert.throws(
    () => validateIssueCreateInput({ title: '', type: 'Bug', priority: 'P0' }),
    /--title/,
  );
  assert.throws(
    () => validateIssueCreateInput({ title: 'x', type: 'Idea', priority: 'P0' }),
    /--type/,
  );
  assert.throws(
    () => validateIssueCreateInput({ title: 'x', type: 'Bug', priority: '' }),
    /--priority/,
  );
  assert.throws(
    () => validateIssueCreateInput({ title: 'x', type: 'Bug', priority: 'P4' }),
    /--priority/,
  );
  assert.throws(
    () =>
      validateIssueCreateInput({
        title: 'x',
        type: 'Bug',
        priority: 'P1',
        body: 'a',
        bodyFile: 'b.md',
      }),
    /not both/,
  );
});

test('buildCreateIssueInput produces atomic GraphQL CreateIssueInput with Type, Priority, labels, and parent', () => {
  const input = parseIssueCreateArgs([
    '--title',
    'fix(server): handle timeout',
    '--type',
    'Bug',
    '--priority',
    'P0',
    '--label',
    'ready-for-agent',
    '--parent',
    '8100',
  ]);
  const payload = buildCreateIssueInput({ input, metadata, bodyText: 'details' });
  assert.deepEqual(payload, {
    repositoryId: 'R_1',
    title: 'fix(server): handle timeout',
    body: 'details',
    issueTypeId: 'IT_bug',
    issueFields: [{ fieldId: 'IF_prio', singleSelectOptionId: 'OPT_P0' }],
    labelIds: ['LA_ready'],
    parentIssueId: 'I_parent',
  });
});

test('buildCreateIssueInput rejects unknown labels', () => {
  assert.throws(
    () =>
      buildCreateIssueInput({
        input: {
          repo: 'cairn-workspace/cairn',
          title: 't',
          type: 'Task',
          priority: 'P2',
          labels: ['does-not-exist'],
        },
        metadata,
      }),
    /Label not found/,
  );
});
