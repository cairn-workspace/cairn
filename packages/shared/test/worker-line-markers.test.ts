import { describe, expect, it } from 'vitest';
import {
  classifyFences,
  parseLabeledFields,
  unwrapMarkdown,
  WORKER_MARKER_MAX_FIELD_CHARS,
} from '../src/protocol/worker-line-markers.js';

describe('worker-line-markers', () => {
  it('exposes WORKER_MARKER_MAX_FIELD_CHARS and unwraps markdown prefixes and inline emphasis', () => {
    expect(WORKER_MARKER_MAX_FIELD_CHARS).toBe(500);
    expect(unwrapMarkdown('  > > - **`STATUS`**: `done`  ')).toBe('STATUS: done');
    expect(unwrapMarkdown('* `KEY`: value')).toBe('KEY: value');
    expect(unwrapMarkdown('• *ITEM*: **ok**')).toBe('ITEM: ok');
    expect(unwrapMarkdown('plain line')).toBe('plain line');
  });

  it('classifies backtick and tilde fences with length, marker, info-string, and CRLF rules', () => {
    const sample = [
      'outside-1',
      '```ts',
      'inside-backtick',
      '~~~',
      'still-inside',
      '``` trailing-not-close',
      'still-inside-2',
      '```   ',
      'outside-2',
      '```inline-backtick```',
      '~~~~info`with`ticks',
      'inside-tilde',
      '~~~',
      'still-tilde',
      '~~~~~',
      'outside-3',
    ].join('\r\n');

    expect(classifyFences(sample)).toEqual([
      { text: 'outside-1', inFence: false },
      { text: '```ts', inFence: true },
      { text: 'inside-backtick', inFence: true },
      { text: '~~~', inFence: true },
      { text: 'still-inside', inFence: true },
      { text: '``` trailing-not-close', inFence: true },
      { text: 'still-inside-2', inFence: true },
      { text: '```   ', inFence: true },
      { text: 'outside-2', inFence: false },
      { text: '```inline-backtick```', inFence: false },
      { text: '~~~~info`with`ticks', inFence: true },
      { text: 'inside-tilde', inFence: true },
      { text: '~~~', inFence: true },
      { text: 'still-tilde', inFence: true },
      { text: '~~~~~', inFence: true },
      { text: 'outside-3', inFence: false },
    ]);
  });

  it('parses labeled fields from markdown-wrapped lines and returns null on non-matching lines', () => {
    const startsWithLabel = /^(?:STATE|DETAIL):/;
    const labelAt = /\b(STATE|DETAIL):/g;

    expect(parseLabeledFields('unrelated text', startsWithLabel, labelAt)).toBeNull();
    expect(
      parseLabeledFields(
        '> - **STATE**: `blocked` DETAIL: waiting for `review`  ',
        startsWithLabel,
        labelAt,
      ),
    ).toEqual([
      { label: 'STATE', value: 'blocked' },
      { label: 'DETAIL', value: 'waiting for review' },
    ]);
    expect(parseLabeledFields('STATE: ready', startsWithLabel, labelAt)).toEqual([
      { label: 'STATE', value: 'ready' },
    ]);
  });
});
