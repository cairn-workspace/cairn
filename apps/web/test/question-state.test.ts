import { afterEach, describe, expect, test } from 'vitest';
import { questionState } from '../src/coordinator/question-state.js';

const IDS = ['q1', 'q2', 'q3'];

afterEach(() => {
  for (const id of IDS) questionState.release(id);
});

describe('question state answer commit', () => {
  test('commit hides the question immediately and marks it as answer-committing', () => {
    expect(questionState.isDismissing('q1')).toBe(false);
    expect(questionState.isAnswerCommitting('q1')).toBe(false);

    questionState.commit('q1');

    expect(questionState.isDismissing('q1')).toBe(true);
    expect(questionState.isCommitting('q1')).toBe(true);
    expect(questionState.isAnswerCommitting('q1')).toBe(true);
  });

  test('release restores the question so a failed submit can be retried', () => {
    questionState.commit('q1');
    questionState.release('q1');

    expect(questionState.isDismissing('q1')).toBe(false);
    expect(questionState.isCommitting('q1')).toBe(false);
    expect(questionState.isAnswerCommitting('q1')).toBe(false);
  });

  test('commit is idempotent while already committed', () => {
    let changes = 0;
    const unsub = questionState.subscribe(() => {
      changes += 1;
    });
    questionState.commit('q1');
    questionState.commit('q1');
    unsub();

    expect(changes).toBe(1);
    expect(questionState.isAnswerCommitting('q1')).toBe(true);
  });

  test('commit records committed answers for optimistic receipt and release clears them', () => {
    const answers = [{ header: '合并确认', choices: ['合并到主干并验收上线'] }];
    questionState.commit('q2', answers);
    expect(questionState.committedAnswersOf('q2')).toEqual(answers);
    questionState.release('q2');
    expect(questionState.committedAnswersOf('q2')).toBeNull();
  });
});
