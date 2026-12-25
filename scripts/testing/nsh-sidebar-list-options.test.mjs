import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SIDEBAR_LIST_OPTIONS,
  filterSidebarTodos,
  groupSidebarTodosByStatus,
  isDefaultSidebarListOptions,
  parseManualUnreadIds,
  parseSidebarListOptions,
  toggleSidebarStateList,
} from '../../apps/nsh/src/lib/sidebar-list-options.ts';

const DAY_MS = 86_400_000;
const NOW = 1_800_000_000_000;
const sectionOf = (t) => t.section ?? 'working';

test('parseSidebarListOptions returns defaults for invalid input and sanitizes valid JSON', () => {
  assert.deepEqual(parseSidebarListOptions(null), DEFAULT_SIDEBAR_LIST_OPTIONS);
  assert.deepEqual(parseSidebarListOptions('{broken'), DEFAULT_SIDEBAR_LIST_OPTIONS);
  assert.equal(isDefaultSidebarListOptions(DEFAULT_SIDEBAR_LIST_OPTIONS), true);

  const custom = parseSidebarListOptions(
    JSON.stringify({
      groupBy: 'status',
      projectId: 'p2',
      states: ['needs_input', 'resolved', 'bogus'],
      hideFinishedAfterDays: 7,
    }),
  );
  assert.deepEqual(custom, {
    groupBy: 'status',
    projectId: 'p2',
    states: ['needs_input', 'resolved'],
    hideFinishedAfterDays: 7,
  });
  assert.equal(isDefaultSidebarListOptions(custom), false);
});

test('filterSidebarTodos enforces project, state, and hideFinishedAfterDays filters', () => {
  const todos = [
    { id: 't1', title: 'A', projectId: 'p1', section: 'working' },
    { id: 't2', title: 'B', projectId: 'p2', section: 'needs_input' },
    { id: 't3', title: 'C', projectId: 'p1', section: 'resolved', lastRunAt: NOW - 2 * DAY_MS },
    { id: 't4', title: 'D', projectId: 'p1', section: 'resolved', lastRunAt: NOW - 10 * DAY_MS },
    { id: 't5', title: 'E', projectId: 'p1', section: 'failed' },
  ];

  assert.deepEqual(
    filterSidebarTodos(todos, DEFAULT_SIDEBAR_LIST_OPTIONS, sectionOf, NOW).map((t) => t.id),
    ['t1', 't2'],
  );

  assert.deepEqual(
    filterSidebarTodos(
      todos,
      {
        groupBy: 'project',
        projectId: 'p1',
        states: ['working', 'resolved', 'failed'],
        hideFinishedAfterDays: 7,
      },
      sectionOf,
      NOW,
    ).map((t) => t.id),
    ['t1', 't3', 't5'],
  );
});

test('groupSidebarTodosByStatus orders buckets by canonical status priority', () => {
  const todos = [
    { id: 't1', title: 'Done', section: 'resolved' },
    { id: 't2', title: 'Run', section: 'working' },
    { id: 't3', title: 'Wait', section: 'needs_input' },
    { id: 't4', title: 'Err', section: 'failed' },
  ];
  assert.deepEqual(
    groupSidebarTodosByStatus(todos, sectionOf).map((g) => [g.id, g.items.map((t) => t.id)]),
    [
      ['needs_input', ['t3']],
      ['working', ['t2']],
      ['failed', ['t4']],
      ['resolved', ['t1']],
    ],
  );
});

test('toggleSidebarStateList keeps at least one state enabled and preserves canonical order', () => {
  assert.deepEqual(toggleSidebarStateList(['needs_input', 'working'], 'resolved'), [
    'needs_input',
    'working',
    'resolved',
  ]);
  assert.deepEqual(toggleSidebarStateList(['needs_input', 'working'], 'working'), ['needs_input']);
  assert.deepEqual(toggleSidebarStateList(['needs_input'], 'needs_input'), ['needs_input']);
});

test('parseManualUnreadIds deduplicates valid non-empty strings', () => {
  assert.deepEqual(parseManualUnreadIds(null), []);
  assert.deepEqual(parseManualUnreadIds('nope'), []);
  assert.deepEqual(parseManualUnreadIds(JSON.stringify(['t1', '', 9, 't2', 't1'])), ['t1', 't2']);
});
