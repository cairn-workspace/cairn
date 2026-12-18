import { expect, test } from 'vitest';
import type { TodoRecord } from '../src/fixtures/records.js';
import { madeListOf } from '../src/board/work-panel.js';

function todo(over: Partial<TodoRecord>): TodoRecord {
  return {
    id: 't',
    teamId: 'team',
    projectId: 'p1',
    title: 'x',
    spec: '',
    phase: 'done',
    phaseAt: 1,
    output: 'document',
    ...over,
  } as TodoRecord;
}

test('the drawer count and the list are the same selection, with or without a filter', () => {
  const todos = [
    todo({ id: 'a' }),
    todo({ id: 'b', output: 'code' }),
    todo({ id: 'c', projectId: 'gone' }),
    todo({ id: 'd', title: 'needle' }),
  ];
  const archivedProjects = new Set(['gone']);
  expect(madeListOf(todos, archivedProjects, false).map((item) => item.id)).toEqual(['a', 'd']);
  expect(
    madeListOf(todos, archivedProjects, false, (item) => item.title === 'needle').map(
      (item) => item.id,
    ),
  ).toEqual(['d']);
});
