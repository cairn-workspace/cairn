import { describe, expect, test } from 'vitest';
import { foldTaskCards, placeReportCards, todoGlanceOf } from '../src/coordinator/chief-task-refs.js';
import type { GroupedRow } from '../src/coordinator/thread-activity.js';
import type { TodoGlance } from '../src/detail/segments.js';
import type { ChiefStreamItem } from '../src/types/records.js';

const glances = new Map([
  ['a1', { phase: 'building' as const, seq: 7, title: 'Read the repo' }],
  ['b2', { phase: 'done' as const, seq: 8, title: 'Write docs' }],
]);

describe('foldTaskCards', () => {
  const rows = (...items: ChiefStreamItem[]): GroupedRow[] => items.map((item, i) => ({ item, i }));
  const user: ChiefStreamItem = { kind: 'user', id: 'u1', text: 'go' };
  const reply: ChiefStreamItem = { kind: 'robot', id: 'r1', seconds: '', markdown: 'Started it.' };
  const questionItem = (status: 'pending' | 'answered'): ChiefStreamItem => ({
    kind: 'question',
    id: 'q1',
    requestId: 'req-1',
    status,
    questions: [{ header: 'Pick', question: 'Which one?', options: [{ label: 'A' }] }],
    answers: null,
    createdAt: 3,
  });
  const card = (todoId: string): ChiefStreamItem => ({
    kind: 'task-card', id: `${todoId}:card`, todoId, projectId: 'p1', seq: null, title: null,
  });

  test('cards after a reply fold into that reply and leave no row of their own', () => {
    const list = rows(user, reply, card('a1'), card('b2'));
    const folded = foldTaskCards(list);
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot']);
    expect(folded.startedBy.get(reply)).toEqual(['a1', 'b2']);
    expect(folded.startedBy.size).toBe(1);
  });

  test('a card with no reply before it keeps its own row', () => {
    const folded = foldTaskCards(rows(card('a1'), user));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['task-card', 'user']);
    expect(folded.startedBy.size).toBe(0);
  });

  test('a card the page cannot describe yet still folds into the turn message, never a bare row', () => {
    const folded = foldTaskCards(rows(user, reply, card('zz')));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot']);
    expect(folded.startedBy.get(reply)).toEqual(['zz']);
  });

  test('an unknown card does not stop the next card from folding into the reply', () => {
    const folded = foldTaskCards(rows(user, reply, card('zz'), card('a1')));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot']);
    expect(folded.startedBy.get(reply)).toEqual(['zz', 'a1']);
  });

  test('a card whose turn asked a question hangs on the question card, not on its own row', () => {
    const question = questionItem('pending');
    const folded = foldTaskCards(rows(user, card('a1'), question));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'question']);
    expect(folded.startedBy.get(question)).toEqual(['a1']);
  });

  test('a question owns a card only while its turn has no reply or working row', () => {
    const question = questionItem('answered');
    const folded = foldTaskCards(rows(user, card('a1'), question, reply));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'question', 'robot']);
    expect(folded.startedBy.get(reply)).toEqual(['a1']);
    expect(folded.startedBy.has(question)).toBe(false);
  });

  test('a card in a new turn never hangs on the previous turn\'s reply', () => {
    const earlier: ChiefStreamItem = { kind: 'user', id: 'u0', text: 'before' };
    const folded = foldTaskCards(rows(earlier, reply, user, card('a1')));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'user', 'task-card']);
    expect(folded.startedBy.size).toBe(0);
  });

  test('cards of a turn still running hang on its live row, not on the previous reply', () => {
    const earlier: ChiefStreamItem = { kind: 'robot', id: 'r0', seconds: '', markdown: 'Earlier.' };
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const list = rows(user, earlier, card('a1'), card('b2'), live);
    const folded = foldTaskCards(list);
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'streaming']);
    expect(folded.startedBy.get(live)).toEqual(['a1', 'b2']);
    expect(folded.startedBy.has(earlier)).toBe(false);
  });

  test('cards before a landed reply stay on that reply while the status row lingers', () => {
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const folded = foldTaskCards(rows(user, card('a1'), card('b2'), reply, live));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'streaming']);
    expect(folded.startedBy.get(reply)).toEqual(['a1', 'b2']);
    expect(folded.startedBy.has(live)).toBe(false);
  });

  test('cards before a reply fold into it once the status row is gone', () => {
    const folded = foldTaskCards(rows(user, card('a1'), card('b2'), reply));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot']);
    expect(folded.startedBy.get(reply)).toEqual(['a1', 'b2']);
  });

  test('a live row after a later user message does not take an earlier turn\'s cards', () => {
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const next: ChiefStreamItem = { kind: 'user', id: 'u2', text: 'more' };
    const folded = foldTaskCards(rows(user, reply, card('a1'), next, live));
    expect(folded.startedBy.get(reply)).toEqual(['a1']);
    expect(folded.startedBy.has(live)).toBe(false);
  });

  test('an unchanged fold hands the reply the same list, so its row does not re-render', () => {
    const list = rows(user, reply, card('a1'));
    expect(foldTaskCards(list).startedBy.get(reply)).toBe(
      foldTaskCards(list).startedBy.get(reply),
    );
  });

  test('a later completion report never steals the card from the message that dispatched it', () => {
    const earlier: ChiefStreamItem = { kind: 'robot', id: 'r0', seconds: '', markdown: 'Earlier.' };
    const dispatch: ChiefStreamItem = {
      kind: 'robot',
      id: 'r1',
      seconds: '',
      markdown: 'Dispatching.',
    };
    const completion: ChiefStreamItem = {
      kind: 'robot',
      id: 'r2',
      seconds: '',
      markdown: 'Done.',
      report: { todoId: 'a1', buildId: 'b1' },
    };
    const before = rows(user, earlier, dispatch, card('a1'));
    const after = rows(user, earlier, dispatch, card('a1'), completion);

    const foldedBefore = foldTaskCards(before);
    expect(foldedBefore.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'robot']);
    expect(foldedBefore.startedBy.get(dispatch)).toEqual(['a1']);
    expect(foldedBefore.startedBy.has(earlier)).toBe(false);

    const foldedAfter = foldTaskCards(after);
    expect(foldedAfter.rows.map((row) => row.item.kind)).toEqual([
      'user',
      'robot',
      'robot',
      'robot',
    ]);
    expect(foldedAfter.startedBy.get(dispatch)).toEqual(['a1']);
    expect(foldedAfter.startedBy.has(completion)).toBe(false);
  });

  test('a completion wake after a streaming dispatch row keeps the card on the dispatch row', () => {
    const earlier: ChiefStreamItem = { kind: 'robot', id: 'r0', seconds: '', markdown: 'Earlier.' };
    const dispatch: ChiefStreamItem = { kind: 'streaming', label: '正在派发任务' };
    const wake: ChiefStreamItem = {
      kind: 'robot',
      id: 'r2',
      seconds: '',
      markdown: 'Worker finished.',
      report: { todoId: 'a1', buildId: 'b1' },
    };
    const before = rows(user, earlier, dispatch, card('a1'));
    const after = rows(user, earlier, dispatch, card('a1'), wake);

    expect(foldTaskCards(before).startedBy.get(dispatch)).toEqual(['a1']);
    const foldedAfter = foldTaskCards(after);
    expect(foldedAfter.startedBy.get(dispatch)).toEqual(['a1']);
    expect(foldedAfter.startedBy.has(wake)).toBe(false);
  });

  test('a later reply in the same turn never steals a card that already has a dispatching message', () => {
    const dispatch: ChiefStreamItem = { kind: 'robot', id: 'r1', seconds: '', markdown: 'Sent.' };
    const later: ChiefStreamItem = { kind: 'robot', id: 'r2', seconds: '', markdown: 'Also.' };
    const folded = foldTaskCards(rows(user, dispatch, card('a1'), later));
    expect(folded.startedBy.get(dispatch)).toEqual(['a1']);
    expect(folded.startedBy.has(later)).toBe(false);
  });

  test('a card whose task is already mentioned in an earlier reply folds into that reply, not the trailing live row', () => {
    const earlier: ChiefStreamItem = {
      kind: 'robot',
      id: 'r0',
      seconds: '',
      markdown: 'Started [Read the repo](todo:a1) already.',
    };
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const folded = foldTaskCards(rows(user, earlier, card('a1'), live));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'streaming']);
    expect(folded.startedBy.get(earlier)).toEqual(['a1']);
    expect(folded.startedBy.has(live)).toBe(false);
  });

  test('cards dispatched before a mid-turn steer fold into the active streaming row while waiting for the reply', () => {
    const steer: ChiefStreamItem = { kind: 'user', id: 'u2', text: 'also check dark mode', pending: 'steering' };
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const folded = foldTaskCards(rows(user, card('a1'), card('b2'), steer, live));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'user', 'streaming']);
    expect(folded.startedBy.get(live)).toEqual(['a1', 'b2']);
  });

  test('cards after an interim chief segment and a mid-turn steer fold into the active streaming row', () => {
    const seg: ChiefStreamItem = { kind: 'robot', id: 'chief-msg-step1-seg-0', seconds: '', markdown: '我先去派发任务。' };
    const steer: ChiefStreamItem = { kind: 'user', id: 'u2', text: '顺便测一下移动端', pending: 'steering' };
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    const folded = foldTaskCards(rows(user, seg, card('a1'), steer, live));
    expect(folded.rows.map((row) => row.item.kind)).toEqual(['user', 'robot', 'user', 'streaming']);
    expect(folded.startedBy.get(live)).toEqual(['a1']);
    expect(folded.startedBy.has(seg)).toBe(false);
  });

  test('cards from an errored or stopped turn without a reply are never swallowed by a later turn live row', () => {
    const nextUser: ChiefStreamItem = { kind: 'user', id: 'u2', text: 'try again' };
    const live: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };

    const erroredTurn: ChiefStreamItem = { kind: 'error', id: 'e1', text: 'boom' };
    const foldedError = foldTaskCards(rows(user, card('a1'), erroredTurn, nextUser, live));
    expect(foldedError.rows.map((row) => row.item.kind)).toEqual([
      'user',
      'task-card',
      'error',
      'user',
      'streaming',
    ]);
    expect(foldedError.startedBy.has(live)).toBe(false);

    const stoppedTurn: ChiefStreamItem = { kind: 'stopped', id: 's1', todos: [] };
    const foldedStopped = foldTaskCards(rows(user, card('a1'), stoppedTurn, nextUser, live));
    expect(foldedStopped.rows.map((row) => row.item.kind)).toEqual([
      'user',
      'task-card',
      'stopped',
      'user',
      'streaming',
    ]);
    expect(foldedStopped.startedBy.has(live)).toBe(false);
  });
});

function robot(id: string, report?: { todoId: string; buildId: string }): ChiefStreamItem {
  return {
    kind: 'robot',
    id,
    seconds: '',
    ...(report !== undefined ? { report } : {}),
  };
}

function reportGlance(buildId: string): TodoGlance {
  return todoGlanceOf({ phase: 'done', title: 'research', output: 'info', latestBuildId: buildId });
}

function rowsOf(items: readonly ChiefStreamItem[]): GroupedRow[] {
  return items.map((item, i) => ({ item, i }));
}

describe('placeReportCards keeps inline TaskCards anchored', () => {
  test('a completion report does not move an already-anchored TaskCard off its dispatching message', () => {
    const dispatch = robot('dispatch');
    const completion = robot('completion', { todoId: 'task', buildId: 'b-done' });
    const rows = rowsOf([dispatch, completion]);
    const startedBy = new Map([[dispatch, ['task']]]);
    const glances = new Map([['task', reportGlance('b-done')]]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['task']);
    expect(placed.has(completion)).toBe(false);
  });

  test('an anchored TaskCard stays put even when several later reports carry the same todoId', () => {
    const dispatch = robot('dispatch');
    const midReport = robot('mid-report', { todoId: 'task', buildId: 'b-old' });
    const finalReport = robot('final-report', { todoId: 'task', buildId: 'b-done' });
    const rows = rowsOf([dispatch, midReport, finalReport]);
    const startedBy = new Map([[dispatch, ['task']]]);
    const glances = new Map([['task', reportGlance('b-done')]]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['task']);
    expect(placed.has(midReport)).toBe(false);
    expect(placed.has(finalReport)).toBe(false);
  });

  test('a report still places a card when no earlier message anchored the todoId', () => {
    const notice = robot('notice', { todoId: 'unanchored', buildId: 'b-1' });
    const rows = rowsOf([notice]);

    const placed = placeReportCards(
      rows,
      new Map(),
      new Map([['unanchored', reportGlance('b-1')]]),
      new Set(),
    );

    expect(placed.get(notice)).toEqual(['unanchored']);
  });

  test('anchored and unanchored todoIds on the same conversation do not interfere', () => {
    const dispatch = robot('dispatch');
    const completion = robot('completion', { todoId: 'anchored', buildId: 'b-1' });
    const standalone = robot('standalone', { todoId: 'fresh', buildId: 'b-2' });
    const rows = rowsOf([dispatch, completion, standalone]);
    const startedBy = new Map([[dispatch, ['anchored']]]);
    const glances = new Map([
      ['anchored', reportGlance('b-1')],
      ['fresh', reportGlance('b-2')],
    ]);

    const placed = placeReportCards(rows, startedBy, glances, new Set());

    expect(placed.get(dispatch)).toEqual(['anchored']);
    expect(placed.has(completion)).toBe(false);
    expect(placed.get(standalone)).toEqual(['fresh']);
  });
});
