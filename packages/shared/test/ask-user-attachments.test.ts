import { describe, expect, test } from 'vitest';
import {
  ASK_USER_ANSWER_MAX_ATTACHMENTS,
  askUserAnswerAttachmentTokenSchema,
  askUserAnswerSchema,
  askUserAnswersText,
  formatAskUserAnswerText,
  IMAGE_ATTACHMENT_ACCEPT,
  parseAttachmentTokenLines,
} from '../src/index.js';

describe('ask_user answer attachments contract', () => {
  test('forwarded answers keep image-only and mixed attachments on readable lines', () => {
    const questions = ['First', 'Second'].map((header) => ({
      header,
      question: header,
      options: [],
    }));
    const image = '![a.png](attachment:t1/a.png)';
    const first = { header: 'First', attachments: [image] };
    const second = {
      header: 'Second',
      text: 'See this',
      attachments: ['![b.png](attachment:t1/b.png)'],
    };
    expect(askUserAnswersText({ questions: questions.slice(0, 1) }, [first])).toBe(image);
    const forwarded = askUserAnswersText({ questions }, [first, second]);
    expect(forwarded).toContain('Second: See this');
    expect(parseAttachmentTokenLines(forwarded).map((ref) => ref.attachmentId)).toEqual(['a', 'b']);
  });

  test('IMAGE_ATTACHMENT_ACCEPT covers all allowed image extensions', () => {
    expect(IMAGE_ATTACHMENT_ACCEPT.split(',')).toEqual([
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.svg',
      '.bmp',
      '.ico',
      '.avif',
    ]);
  });

  test('askUserAnswerSchema accepts image-only, choice+image, and text+image answers', () => {
    const imgA = '![shot-1.png](attachment:team1/att1.png)';
    const imgB = '![shot-2.webp](attachment:team1/att2.webp)';

    expect(
      askUserAnswerSchema.safeParse({
        header: 'Screenshot',
        attachments: [imgA],
      }).success,
    ).toBe(true);

    expect(
      askUserAnswerSchema.safeParse({
        header: 'Choice',
        choices: ['Option A'],
        attachments: [imgA, imgB],
      }).success,
    ).toBe(true);

    expect(
      askUserAnswerSchema.safeParse({
        header: 'FreeText',
        text: 'See attached',
        attachments: [imgA],
      }).success,
    ).toBe(true);

    expect(
      askUserAnswerSchema.safeParse({
        header: 'ChoiceWithEmptyChoices',
        choices: [],
        attachments: [imgA],
      }).success,
    ).toBe(true);
  });

  test('askUserAnswerAttachmentTokenSchema rejects non-image extensions and multiline injection', () => {
    expect(
      askUserAnswerAttachmentTokenSchema.safeParse('![a.png](attachment:team1/att1.png)').success,
    ).toBe(true);
    expect(
      askUserAnswerAttachmentTokenSchema.safeParse('![doc.pdf](attachment:team1/att1.pdf)').success,
    ).toBe(false);
    expect(
      askUserAnswerAttachmentTokenSchema.safeParse('![a.png](attachment:team1/att1.png)\ninjected')
        .success,
    ).toBe(false);
    expect(askUserAnswerAttachmentTokenSchema.safeParse('not an attachment token').success).toBe(
      false,
    );
  });

  test('askUserAnswerSchema rejects >10 attachments, empty answers without attachments, and choices+text together', () => {
    const img = '![a.png](attachment:team1/att1.png)';
    expect(
      askUserAnswerSchema.safeParse({
        header: 'TooMany',
        attachments: Array.from({ length: ASK_USER_ANSWER_MAX_ATTACHMENTS + 1 }, () => img),
      }).success,
    ).toBe(false);

    expect(
      askUserAnswerSchema.safeParse({
        header: 'Empty',
        attachments: [],
      }).success,
    ).toBe(false);

    expect(
      askUserAnswerSchema.safeParse({
        header: 'Both',
        choices: ['A'],
        text: 'B',
        attachments: [img],
      }).success,
    ).toBe(false);
  });

  test('formatAskUserAnswerText formats text-only, choice-only, image-only, and combined answers consistently', () => {
    const imgA = '![a.png](attachment:t1/a.png)';
    const imgB = '![b.png](attachment:t1/b.png)';

    expect(formatAskUserAnswerText({ header: 'A', choices: ['X', 'Y'] })).toBe('X, Y');
    expect(formatAskUserAnswerText({ header: 'A', choices: ['X', 'Y'] }, '、')).toBe('X、Y');
    expect(formatAskUserAnswerText({ header: 'B', text: '  hello  ' })).toBe('hello');
    expect(formatAskUserAnswerText({ header: 'C', choices: [], attachments: [imgA, imgB] })).toBe(
      `${imgA}\n${imgB}`,
    );
    expect(formatAskUserAnswerText({ header: 'D', choices: ['X'], attachments: [imgA] })).toBe(
      `X\n${imgA}`,
    );
    expect(formatAskUserAnswerText({ header: 'E', text: 'see', attachments: [imgA] })).toBe(
      `see\n${imgA}`,
    );
  });
});
