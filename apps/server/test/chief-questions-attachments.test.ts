import type { AskUserQuestionContent } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  assertAnswerAttachmentTeam,
  validateAnswers,
} from '../src/services/coordinator/coordinator-questions.js';

const image = '![screen.png](attachment:team/screen.png)';
const card: AskUserQuestionContent = {
  kind: 'ask_user_question',
  requestId: 'ask-images',
  status: 'pending',
  questions: [{ header: 'Screen', question: 'Which screen?', options: [] }],
  answers: null,
};

describe('question answer attachments', () => {
  test('only image references from the answering team are accepted', () => {
    const answers = [{ header: 'Screen', attachments: [image] }];
    expect(() => assertAnswerAttachmentTeam('team', answers)).not.toThrow();
    expect(() => assertAnswerAttachmentTeam('other', answers)).toThrow(/another team/);
    expect(() =>
      assertAnswerAttachmentTeam('team', [
        { header: 'Screen', attachments: ['![note.pdf](attachment:team/note.pdf)'] },
      ]),
    ).toThrow(/image/);
  });

  test('free-text questions keep images with or without a caption and reject choices', () => {
    const answer = { header: 'Screen', attachments: [image] };
    expect(() => validateAnswers(card, [{ header: 'Screen', text: '   ' }])).toThrow(/text/);
    expect(validateAnswers(card, [{ ...answer, text: '   ' }])).toEqual([answer]);
    expect(validateAnswers(card, [{ ...answer, text: '  Here ' }])).toEqual([
      { ...answer, text: 'Here' },
    ]);
    expect(() => validateAnswers(card, [{ ...answer, choices: ['A'] }])).toThrow(/text/);
    expect(() => validateAnswers(card, [answer], { allowAttachments: false })).toThrow(
      /does not accept/,
    );
  });

  test('images do not override single-select or multi-select rules', () => {
    const question = {
      header: 'Screen',
      question: 'Which?',
      options: [{ label: 'A' }, { label: 'B' }],
    };
    const single = { ...card, questions: [question] };
    const answer = { header: 'Screen', attachments: [image] };
    const both = { ...answer, choices: ['A', 'B'] };
    const choiceOnly = { header: 'Screen', choices: ['A'] };
    expect(validateAnswers(single, [choiceOnly])).toEqual([choiceOnly]);
    expect(() => validateAnswers(single, [{ header: 'Screen', choices: [] }])).toThrow(/choices/);
    expect(validateAnswers(single, [answer])).toEqual([answer]);
    expect(() => validateAnswers(single, [{ ...answer, text: 'A' }])).toThrow(/choices/);
    expect(() => validateAnswers(single, [both])).toThrow(/single-select/);
    expect(
      validateAnswers({ ...card, questions: [{ ...question, multiSelect: true }] }, [both]),
    ).toEqual([both]);
  });
});
