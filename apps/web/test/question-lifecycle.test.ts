import { describe, expect, test } from 'vitest';
import type { ChiefStreamItem } from '../src/types/records.js';
import { answerViewOf, awaitingStream } from '../src/coordinator/question-lifecycle.js';

describe('a pending question stops the conversation saying it is working, until the owner speaks', () => {
  const working: ChiefStreamItem = { kind: 'streaming', label: '处理中…', startedAt: 5, signalAt: 6 };
  const asked = {
    kind: 'question',
    id: 'ask-1',
    requestId: 'ask-1',
    status: 'pending',
    questions: [{ header: 'H', question: 'Q?', options: [{ label: 'A' }] }],
    answers: null,
  } as ChiefStreamItem;
  const user: ChiefStreamItem = { kind: 'user', text: 'hi' };

  test('the working row leaves the stream while the question waits', () => {
    expect(awaitingStream([user, asked, working])).toEqual([user, asked]);
  });

  test('a message sent after the question brings the working row back', () => {
    const stream = [asked, user, working];
    expect(awaitingStream(stream)).toBe(stream);
  });

  test('with no pending question the stream is returned untouched', () => {
    const stream = [user, working];
    expect(awaitingStream(stream)).toBe(stream);
  });
});

describe('the receipt reads one answer per question', () => {
  test('choices join with the list mark, free text counts, nothing gives an empty line', () => {
    expect(answerViewOf({ header: 'A', choices: ['x', 'y'] }).text).toBe('x、y');
    expect(answerViewOf({ header: 'B', text: ' later ' }).text).toBe('later');
    expect(answerViewOf({ header: 'C' }).text).toBe('');
    expect(answerViewOf(undefined).text).toBe('');
  });

  test('answerViewOf separates image attachments from text and handles image-only answers', () => {
    const view = answerViewOf({
      header: 'Ref',
      choices: ['Option A'],
      attachments: ['![shot.png](attachment:t1/img1.png)'],
    });
    expect(view.text).toBe('Option A');
    expect(view.attachments).toEqual([{ name: 'shot.png', key: 't1/img1.png' }]);

    const imageOnly = answerViewOf({
      header: 'Ref',
      choices: [],
      attachments: ['![only.png](attachment:t1/img2.png)'],
    });
    expect(imageOnly.text).toBe('');
    expect(imageOnly.attachments).toEqual([{ name: 'only.png', key: 't1/img2.png' }]);
  });
});
