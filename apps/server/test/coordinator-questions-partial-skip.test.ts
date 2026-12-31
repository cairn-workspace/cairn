import {
  type AskUserQuestionContent,
  askUserAnswerSchema,
  askUserAnswersText,
  formatAskUserAnswerText,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { validateAnswers } from '../src/runtime/coordinator/coordinator-questions.js';

const multiCard: AskUserQuestionContent = {
  kind: 'ask_user_question',
  requestId: 'ask-partial-skip',
  status: 'pending',
  questions: [
    {
      header: '渠道',
      question: '走哪个渠道？',
      options: [{ label: '稳定版' }, { label: '测试版' }],
    },
    { header: '备注', question: '补充备注？', options: [] },
    { header: '通知', question: '是否通知团队？', options: [{ label: '是' }, { label: '否' }] },
  ],
  answers: null,
};

describe('multi-question partial skip', () => {
  test('askUserAnswerSchema accepts skipped: true alone and rejects mixing it with content', () => {
    expect(askUserAnswerSchema.safeParse({ header: '备注', skipped: true }).success).toBe(true);
    expect(
      askUserAnswerSchema.safeParse({ header: '备注', skipped: true, text: 'hi' }).success,
    ).toBe(false);
    expect(
      askUserAnswerSchema.safeParse({ header: '渠道', skipped: true, choices: ['稳定版'] }).success,
    ).toBe(false);
    expect(
      askUserAnswerSchema.safeParse({
        header: '备注',
        skipped: true,
        attachments: ['![a.png](attachment:team/a.png)'],
      }).success,
    ).toBe(false);
  });

  test('validateAnswers allows skipping some questions while answering at least one', () => {
    const validated = validateAnswers(multiCard, [
      { header: '渠道', choices: ['稳定版'] },
      { header: '备注', skipped: true },
      { header: '通知', choices: ['是'] },
    ]);
    expect(validated).toEqual([
      { header: '渠道', choices: ['稳定版'] },
      { header: '备注', skipped: true },
      { header: '通知', choices: ['是'] },
    ]);
    expect(formatAskUserAnswerText(validated[1])).toBe('(skipped)');
    expect(askUserAnswersText(multiCard, validated)).toBe(
      '渠道: 稳定版\n备注: (skipped)\n通知: 是',
    );
  });

  test('validateAnswers rejects skipping all questions', () => {
    expect(() =>
      validateAnswers(multiCard, [
        { header: '渠道', skipped: true },
        { header: '备注', skipped: true },
        { header: '通知', skipped: true },
      ]),
    ).toThrow(/at least one question/i);
  });

  test('validateAnswers rejects skipping an approval question or a single-question merge card', () => {
    const approvalCard: AskUserQuestionContent = {
      ...multiCard,
      questions: [
        {
          header: '批准',
          question: '允许合入吗？',
          options: [
            { label: '允许', decision: 'allow-once' },
            { label: '拒绝', decision: 'refuse' },
          ],
        },
        { header: '渠道', question: '走哪个渠道？', options: [{ label: '稳定版' }] },
      ],
    };
    expect(() =>
      validateAnswers(approvalCard, [
        { header: '批准', skipped: true },
        { header: '渠道', choices: ['稳定版'] },
      ]),
    ).toThrow(/cannot be skipped/i);

    const mergeCard: AskUserQuestionContent = {
      kind: 'ask_user_question',
      requestId: 'ask-merge-skip',
      status: 'pending',
      questions: [
        { header: '合并', question: '确认合并？', options: [{ label: '合并' }, { label: '调整' }] },
      ],
      answers: null,
      merge: { sessionId: 'sess-1', headSha: 'abc123', option: '合并', reviseOption: '调整' },
    };
    expect(() => validateAnswers(mergeCard, [{ header: '合并', skipped: true }])).toThrow(
      /at least one question|cannot be skipped/i,
    );
  });
});
