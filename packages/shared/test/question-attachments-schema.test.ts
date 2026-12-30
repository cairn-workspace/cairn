import { describe, expect, test } from 'vitest';
import {
  ASK_USER_CARD_MAX_ATTACHMENTS,
  ASK_USER_TOOL_INPUT_SCHEMA,
  askUserAttachmentSchema,
  askUserQuestionContentSchema,
  extractInlineAttachmentRefs,
  MENTION_KINDS,
  machineAskBodySchema,
  mentionPieces,
  mentionsAsText,
  normalizeQuestionAttachmentText,
  parseMentionLink,
  sanitizeAskUserQuestions,
} from '../src/index.js';

describe('ask_user card attachment contract (#7807 PR 1)', () => {
  test('MENTION_KINDS includes attachment, keeps block images out, and omits @ in mentionsAsText', () => {
    expect(MENTION_KINDS).toContain('attachment');
    expect(parseMentionLink('attachment:att-42', 'prototype.html')).toEqual({
      kind: 'attachment',
      id: 'att-42',
      label: 'prototype.html',
    });
    expect(
      mentionPieces('Compare [prototype.html](attachment:att-42) and ![img](attachment:t1/a.png)'),
    ).toEqual([
      { text: 'Compare ' },
      { mention: { kind: 'attachment', id: 'att-42', label: 'prototype.html' } },
      { text: ' and ![img](attachment:t1/a.png)' },
    ]);
    expect(
      mentionsAsText('See [prototype.html](attachment:att-42) with [Deep](model:gw/deep)'),
    ).toBe('See prototype.html with @Deep');
  });

  test('askUserQuestionContentSchema and machineAskBodySchema validate attachments and attachmentIds up to 8', () => {
    expect(ASK_USER_CARD_MAX_ATTACHMENTS).toBe(8);
    expect(
      askUserAttachmentSchema.parse({
        attachmentId: 'att-1',
        key: 'thread-1/att-1.html',
        label: 'comparison.html',
        ext: 'html',
        mimeType: 'text/html',
        seq: 1,
      }),
    ).toMatchObject({ attachmentId: 'att-1', ext: 'html', seq: 1 });

    const validContent = askUserQuestionContentSchema.parse({
      kind: 'ask_user_question',
      requestId: 'ask-12345678',
      status: 'pending',
      questions: [{ header: 'Pick', question: 'Which layout?', options: [{ label: 'A' }] }],
      answers: null,
      attachments: [
        {
          attachmentId: 'att-1',
          key: 'thread-1/att-1.html',
          label: 'comparison.html',
          ext: 'html',
        },
      ],
    });
    expect(validContent.attachments).toHaveLength(1);

    const tooManyAttachments = Array.from({ length: 9 }, (_, i) => ({
      attachmentId: `att-${i}`,
      key: `t/att-${i}.html`,
      label: `file-${i}.html`,
      ext: 'html',
    }));
    expect(
      askUserQuestionContentSchema.safeParse({
        kind: 'ask_user_question',
        requestId: 'ask-12345678',
        status: 'pending',
        questions: [{ header: 'Pick', question: 'Which layout?', options: [{ label: 'A' }] }],
        answers: null,
        attachments: tooManyAttachments,
      }).success,
    ).toBe(false);

    expect(
      machineAskBodySchema.parse({
        requestId: 'ask-12345678',
        questions: [{ header: 'Pick', question: 'Which layout?', options: [{ label: 'A' }] }],
        attachmentIds: ['att-1', 'att-2'],
      }).attachmentIds,
    ).toEqual(['att-1', 'att-2']);

    expect(
      machineAskBodySchema.safeParse({
        requestId: 'ask-12345678',
        questions: [{ header: 'Pick', question: 'Which layout?', options: [{ label: 'A' }] }],
        attachmentIds: Array.from({ length: 9 }, (_, i) => `att-${i}`),
      }).success,
    ).toBe(false);

    expect(ASK_USER_TOOL_INPUT_SCHEMA.properties).toHaveProperty('attachmentIds');
    expect(ASK_USER_TOOL_INPUT_SCHEMA.properties).toHaveProperty('files');
    expect(ASK_USER_TOOL_INPUT_SCHEMA.properties.questions.items.properties).toHaveProperty(
      'files',
    );
    expect(ASK_USER_TOOL_INPUT_SCHEMA.properties.questions.items.properties).toHaveProperty(
      'attachmentIds',
    );

    const perQuestionContent = askUserQuestionContentSchema.parse({
      kind: 'ask_user_question',
      requestId: 'ask-12345679',
      status: 'pending',
      questions: [
        {
          header: 'Layout',
          question: 'Pick layout',
          options: [{ label: 'A' }],
          attachments: [
            {
              attachmentId: 'att-1',
              key: 'thread-1/att-1.html',
              label: 'layout.html',
              ext: 'html',
            },
          ],
        },
        {
          header: 'Notes',
          question: 'Any notes?',
          options: [{ label: 'No' }],
        },
      ],
      answers: null,
    });
    expect(perQuestionContent.questions[0]?.attachments).toHaveLength(1);
    expect(perQuestionContent.questions[1]?.attachments).toBeUndefined();
  });

  test('extractInlineAttachmentRefs ignores block embeds and collects unique inline refs in order', () => {
    const text =
      '![block](attachment:t1/block.png)\nReview [A](attachment:t1/a.html), [B](attachment:att-2), and [A again](attachment:t1/a.html).';
    expect(extractInlineAttachmentRefs(text)).toEqual(['t1/a.html', 'att-2']);
  });

  test('sanitizeAskUserQuestions strips block embeds, normalizes resolved inline refs, and degrades invalid refs', () => {
    const resolve = (ref: string): string | null => {
      if (ref === 't1/proto.html' || ref === 'att-proto') return 'att-proto';
      if (ref === 'att-report') return 'att-report';
      return null;
    };

    const cleaned = sanitizeAskUserQuestions(
      [
        {
          header: 'Prototype',
          question:
            '![Hero](attachment:t1/hero.png)\nCompare [Prototype A](attachment:t1/proto.html) vs [Missing](attachment:other/secret.html).',
          options: [
            {
              label: 'Ship [Prototype A](attachment:t1/proto.html)',
              description:
                'Details in [Report](attachment:att-report) and [Forged](attachment:bad-id).',
            },
          ],
        },
      ],
      { resolveAttachment: resolve },
    );

    expect(cleaned[0]?.question).toBe('Compare [Prototype A](attachment:att-proto) vs Missing.');
    expect(cleaned[0]?.options[0]?.label).toBe('Ship [Prototype A](attachment:att-proto)');
    expect(cleaned[0]?.options[0]?.description).toBe(
      'Details in [Report](attachment:att-report) and Forged.',
    );
  });

  test('extractInlineAttachmentRefs and normalizeQuestionAttachmentText ignore empty targets and empty labels', () => {
    expect(
      extractInlineAttachmentRefs('See [empty](attachment:) and [valid](attachment:att-1)'),
    ).toEqual(['att-1']);
    expect(
      normalizeQuestionAttachmentText(
        'Keep [ok](attachment:att-1), drop [](attachment:att-1), ignore [blank](attachment:)',
        (ref) => (ref === 'att-1' ? 'att-1' : null),
      ),
    ).toBe('Keep [ok](attachment:att-1), drop , ignore [blank](attachment:)');
  });

  test('sanitizeAskUserQuestions handles undefined descriptions and block-only option labels', () => {
    const cleaned = sanitizeAskUserQuestions(
      [
        {
          header: 'Pick',
          question: 'Choose one',
          options: [
            { label: '![Preview](attachment:t1/preview.png)' },
            { label: 'Plain option', description: 'Keep me' },
          ],
        },
      ],
      { resolveAttachment: () => null },
    );
    expect(cleaned[0]?.options[0]).toEqual({ label: 'Preview' });
    expect(cleaned[0]?.options[1]).toEqual({ label: 'Plain option', description: 'Keep me' });
  });
});
