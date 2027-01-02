import { describe, expect, it } from 'vitest';
import {
  buildQuestionAnswerRecordPayload,
  inputRepeatFilter,
  isMergeApprovalQuestionAnswer,
  parseLegacyQuestionAnswerPrompt,
  questionAnswerRecordPayloadSchema,
} from '../src/index.js';

const IMG_A = '![preview.png](attachment:team1/img-a.png)';
const IMG_B = '![detail.webp](attachment:team1/img-b.webp)';

describe('question-answer-record protocol helpers', () => {
  it('builds structured Q&A payloads across text, choices, image-only, combined, and multi-question answers', () => {
    const payload = buildQuestionAnswerRecordPayload(
      {
        questions: [
          { header: '方案', question: '使用哪个实现？' },
          { header: '参考图', question: '请上传截图' },
          { header: '补充', question: '还有什么说明？' },
          { header: '确认', question: '是否按此继续？' },
        ],
        answers: [
          { header: '方案', choices: ['方案 A', '保留旧接口'] },
          { header: '参考图', attachments: [IMG_A, IMG_B] },
          { header: '补充', text: '重点对齐间距', attachments: [IMG_A] },
          { header: '确认', text: '可以继续' },
        ],
      },
      'req-multi-1',
      'worker',
    );
    expect(questionAnswerRecordPayloadSchema.safeParse(payload).success).toBe(true);
    expect(payload).toEqual({
      requestId: 'req-multi-1',
      source: 'worker',
      items: [
        {
          header: '方案',
          question: '使用哪个实现？',
          answerText: '方案 A、保留旧接口',
        },
        {
          header: '参考图',
          question: '请上传截图',
          answerText: '',
          attachments: [IMG_A, IMG_B],
        },
        {
          header: '补充',
          question: '还有什么说明？',
          answerText: '重点对齐间距',
          attachments: [IMG_A],
        },
        {
          header: '确认',
          question: '是否按此继续？',
          answerText: '可以继续',
        },
      ],
    });
  });

  it('parses legacy English question-answer prompts including indented image tokens and trailing merge instructions', () => {
    const legacy = [
      'The owner answered the question that paused this work.',
      '- 合并确认: 是否批准合并 Draft PR #9007？',
      '  Answer: 批准合并',
      '  第一行备注',
      `  ${IMG_A}`,
      'Use that answer and resume the work; ask again only if the answer is genuinely insufficient.',
      '',
      'Approved PR landing workflow (target `main`):',
      '1. Mark the PR ready if Draft.',
    ].join('\n');

    expect(parseLegacyQuestionAnswerPrompt(legacy, 'question-answer-req-legacy')).toEqual({
      requestId: 'req-legacy',
      source: 'worker',
      items: [
        {
          header: '合并确认',
          question: '是否批准合并 Draft PR #9007？',
          answerText: '批准合并\n第一行备注',
          attachments: [IMG_A],
        },
      ],
    });

    expect(parseLegacyQuestionAnswerPrompt('请帮我修复这个样式问题')).toBeNull();
  });

  it('detects merge-approval answers accurately across all decision branches', () => {
    expect(
      isMergeApprovalQuestionAnswer({
        questions: [
          {
            header: '合并确认',
            question: 'Draft PR #9007 已验收，是否合并到 main？',
            options: [{ label: '批准合并' }, { label: '先修改' }],
          },
        ],
        answers: [{ header: '合并确认', choices: ['批准合并'] }],
      }),
    ).toBe(true);

    expect(
      isMergeApprovalQuestionAnswer({
        questions: [
          {
            header: 'Review',
            question: 'Report ready for PR #9007 — proceed?',
            options: [{ label: 'Approve and merge' }, { label: 'Hold' }],
          },
        ],
        answers: [{ header: 'Review', choices: ['Approve and merge'] }],
      }),
    ).toBe(true);

    expect(
      isMergeApprovalQuestionAnswer({
        questions: [
          {
            header: '交付确认',
            question: '验收报告已附上，是否继续合并？',
            options: [],
          },
        ],
        answers: [{ header: '交付确认', text: '同意合并到 main' }],
      }),
    ).toBe(true);

    // Negative controls: revise / hold / negative on merge card
    for (const answer of [
      { header: '合并确认', choices: ['暂不合并'] },
      { header: '合并确认', choices: ['先修改再合'] },
      { header: '合并确认', text: '不要合并，先调整样式' },
      { header: '合并确认', choices: ['Wait'] },
      { header: '合并确认', choices: ['Revise'] },
    ]) {
      expect(
        isMergeApprovalQuestionAnswer({
          questions: [
            {
              header: '合并确认',
              question: '是否合并 PR #9007 到 main？',
              options: [{ label: '批准合并' }, { label: '暂不合并' }],
            },
          ],
          answers: [answer],
        }),
      ).toBe(false);
    }

    // Negative controls: non-merge question with affirmative answer
    expect(
      isMergeApprovalQuestionAnswer({
        questions: [
          {
            header: '视觉方案',
            question: '选哪一套配色方案？',
            options: [{ label: '方案 A' }, { label: '方案 B' }],
          },
        ],
        answers: [{ header: '视觉方案', choices: ['方案 A'] }],
      }),
    ).toBe(false);
    expect(
      isMergeApprovalQuestionAnswer({
        questions: [{ header: '确认', question: '继续排查吗？', options: [] }],
        answers: [{ header: '确认', text: '好的，继续' }],
      }),
    ).toBe(false);

    // Negative control: empty or null answer
    expect(
      isMergeApprovalQuestionAnswer({
        questions: [{ header: '合并确认', question: '是否合并 PR #9007？', options: [] }],
        answers: null,
      }),
    ).toBe(false);
  });

  it('deduplicates structured server-written question-answer records against daemon user_message echoes', () => {
    const isRepeat = inputRepeatFilter();
    const prompt =
      'The owner answered the question that paused this work.\n- Q: Ok?\n  Answer: Yes';
    expect(
      isRepeat({
        clientMessageId: 'question-answer-req-1',
        text: prompt,
        questionAnswer: {
          requestId: 'req-1',
          source: 'worker',
          items: [{ header: 'Q', question: 'Ok?', answerText: 'Yes' }],
        },
      }),
    ).toBe(false);
    expect(
      isRepeat({
        event: 'user_message',
        input: prompt,
      }),
    ).toBe(true);
  });

  it('on a merge card only the option that merges approves, whatever the words mention', () => {
    const answered = (choice: string) =>
      isMergeApprovalQuestionAnswer({
        questions: [
          { header: '合并确认', question: '要合并到 main 吗？', options: [{ label: '合并' }] },
        ],
        merge: { option: '合并' },
        answers: [{ header: '合并确认', choices: [choice] }],
      });
    expect(answered('合并')).toBe(true);
    expect(answered('这个怎么还停在待合并呀？')).toBe(false);
    expect(answered('HTML 标签应该跟文字合并成一行')).toBe(false);
  });
});
