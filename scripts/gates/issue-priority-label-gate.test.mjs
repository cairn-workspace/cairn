import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateIssuePriorityLabels,
  ISSUE_PRIORITY_MARKER,
  reconcileIssuePriorityComment,
} from './issue-priority-label-gate.mjs';

function makeHarness(initialComments = []) {
  const comments = initialComments.map((c) => ({ ...c }));
  let nextId = 100;
  const ops = [];
  return {
    comments,
    ops,
    api: {
      async createComment(body) {
        const created = { id: nextId++, body };
        comments.push(created);
        ops.push({ type: 'create', id: created.id, body });
      },
      async updateComment(id, body) {
        const hit = comments.find((c) => c.id === id);
        if (hit) hit.body = body;
        ops.push({ type: 'update', id, body });
      },
      async deleteComment(id) {
        const idx = comments.findIndex((c) => c.id === id);
        if (idx >= 0) comments.splice(idx, 1);
        ops.push({ type: 'delete', id });
      },
    },
  };
}

test('flags an open issue with no priority label, posts once, and removes the note once fixed', async () => {
  const evaluated = evaluateIssuePriorityLabels(['bug', 'agent:gemini-web']);
  assert.equal(evaluated.ok, false);
  assert.equal(evaluated.status, 'missing');
  assert.deepEqual(evaluated.levels, []);
  assert.match(evaluated.comment, new RegExp(ISSUE_PRIORITY_MARKER));

  const h = makeHarness([{ id: 1, body: 'unrelated user comment' }]);

  const first = await reconcileIssuePriorityComment({
    labels: ['bug'],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(first.action, 'created');
  assert.equal(h.comments.length, 2);

  const second = await reconcileIssuePriorityComment({
    labels: ['bug'],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(second.action, 'unchanged');
  assert.equal(h.comments.length, 2);

  const fixed = await reconcileIssuePriorityComment({
    labels: ['bug', 'p1'],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(fixed.action, 'deleted');
  assert.equal(h.comments.length, 1);
  assert.equal(h.comments[0].id, 1);
});

test('flags an open issue with two priority labels, updates existing note in place, and removes it when one remains', async () => {
  const evaluated = evaluateIssuePriorityLabels([{ name: 'p2' }, { name: 'p0' }, { name: 'bug' }]);
  assert.equal(evaluated.ok, false);
  assert.equal(evaluated.status, 'multiple');
  assert.deepEqual(evaluated.levels, ['p0', 'p2']);
  assert.match(evaluated.comment, /`p0`, `p2`/);

  const h = makeHarness();

  const missingStep = await reconcileIssuePriorityComment({
    labels: [],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(missingStep.action, 'created');
  assert.equal(h.comments.length, 1);

  const multipleStep = await reconcileIssuePriorityComment({
    labels: ['p0', 'p2'],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(multipleStep.action, 'updated');
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0].body, /`p0`, `p2`/);

  const validStep = await reconcileIssuePriorityComment({
    labels: ['p2'],
    comments: h.comments,
    ...h.api,
  });
  assert.equal(validStep.action, 'deleted');
  assert.equal(h.comments.length, 0);
});

test('accepts each single priority label without commenting', async () => {
  for (const level of ['p0', 'p1', 'p2']) {
    const h = makeHarness();
    const res = await reconcileIssuePriorityComment({
      labels: ['enhancement', level],
      comments: h.comments,
      ...h.api,
    });
    assert.equal(res.evaluation.ok, true);
    assert.deepEqual(res.evaluation.levels, [level]);
    assert.equal(res.action, 'noop');
    assert.equal(h.ops.length, 0);
  }
});

test('workflow listens to opened, reopened, labeled, and unlabeled without mutating labels', () => {
  const workflowPath = resolve(
    import.meta.dirname,
    '../../.github/workflows/issue-priority-label.yml',
  );
  const yml = readFileSync(workflowPath, 'utf8');
  assert.match(yml, /issues:/);
  assert.match(yml, /opened/);
  assert.match(yml, /reopened/);
  assert.match(yml, /labeled/);
  assert.match(yml, /unlabeled/);
  assert.match(yml, /issue-priority-label-gate\.mjs/);
  assert.doesNotMatch(yml, /--add-label|--remove-label/);
});
