import { describe, expect, test } from 'vitest';
import { askQuestionOfContent } from '../src/api/mappers.js';
import { plainQuestionText } from '../src/coordinator/question-item.js';

const forwarded = {
  kind: 'ask_user_question',
  requestId: 'forward-ask-1',
  status: 'pending',
  questions: [{ header: 'Scope', question: 'Which scope should the export cover?', options: [] }],
  answers: null,
  forwardedFrom: { todoId: 'todo-1', buildId: 'build-1', requestId: 'ask-1' },
};

describe('a question forwarded from a task', () => {
  test('keeps its source task and renders as a card even without options', () => {
    const ask = askQuestionOfContent(JSON.stringify(forwarded));
    expect(ask?.forwardedTodoId).toBe('todo-1');
    expect(plainQuestionText({ kind: 'question', id: 'm1', ...ask! })).toBeNull();
  });

  test('a Coordinator question without options is still a plain bubble', () => {
    const { forwardedFrom: _drop, ...own } = forwarded;
    const ask = askQuestionOfContent(JSON.stringify(own));
    expect(ask?.forwardedTodoId).toBeUndefined();
    expect(plainQuestionText({ kind: 'question', id: 'm2', ...ask! })).toBe(
      'Which scope should the export cover?',
    );
  });
});
