import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import { foldTaskCards } from '../src/coordinator/chief-task-refs.js';
import { groupThreadEvents } from '../src/coordinator/thread-activity.js';

const steeredTurn: MessageRow[] = JSON.parse(
  readFileSync(new URL('./fixtures/chief-steered-dispatch-turn.json', import.meta.url), 'utf8'),
);
const FIRST = 'X3db27yKbjl6iNzorZ1LQ';
const SECOND = 'TIr1uPR4xNC7Nj0w7UX3X';

function foldOf(messages: readonly MessageRow[]) {
  const items = mapChiefStream([...messages]);
  return foldTaskCards(groupThreadEvents(items.map((item, i) => ({ item, i }))));
}

describe('a task dispatched in a turn shows once when the owner steers mid-turn', () => {
  test('the reply that names both tasks owns their chips and no chip-only row is left', () => {
    const { rows, startedBy } = foldOf(steeredTurn);
    expect(rows.filter(({ item }) => item.kind === 'task-card')).toEqual([]);
    const reply = rows.find(({ item }) => item.kind === 'robot' && item.id?.endsWith('-seg-0') === true);
    expect(startedBy.get(reply?.item as never)).toEqual([FIRST, SECOND]);
  });

  test('a chip the reply never names stays its own row', () => {
    const silent = steeredTurn.map((row) =>
      row.id.endsWith('-seg-0')
        ? { ...row, content: [{ type: 'text', text: '已分别派发两条任务。' }] }
        : row,
    );
    const { rows } = foldOf(silent);
    expect(rows.filter(({ item }) => item.kind === 'task-card')).toHaveLength(2);
  });
});
