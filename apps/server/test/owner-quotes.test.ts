import { formatAttachmentToken, type TaskSegment } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import { parseScopeQuotes, scopeOwnerSegments } from '../src/runtime/coordinator/owner-quotes.js';

function ownerChatSeg(id: string, text: string): TaskSegment {
  return {
    author: 'owner',
    sourceRef: null,
    text,
    source: { kind: 'chat', threadId: 'th-1', messageId: id, span: 'whole' },
  };
}

describe('owner-quotes', () => {
  it('validates and trims scopeQuotes in parseScopeQuotes', () => {
    expect(parseScopeQuotes({})).toBeUndefined();
    expect(parseScopeQuotes({ scopeQuotes: ['  fix login  ', 'add test'] })).toEqual([
      'fix login',
      'add test',
    ]);
    expect(() => parseScopeQuotes({ scopeQuotes: [] })).toThrow(HttpError);
    expect(() => parseScopeQuotes({ scopeQuotes: 'not-array' })).toThrow(HttpError);
    expect(() => parseScopeQuotes({ scopeQuotes: ['   '] })).toThrow(HttpError);
    expect(() => parseScopeQuotes({ scopeQuotes: [123] })).toThrow(HttpError);
  });

  it('scopes owner segments in original order, deduplicates quotes, and marks chat span as quote', () => {
    const thirdPartySeg: TaskSegment = {
      author: 'third-party',
      sourceRef: null,
      text: 'third party only text',
      source: { kind: 'chat', threadId: 'th-1', messageId: 'a1', span: 'whole' },
    };
    const seg1 = ownerChatSeg('u1', 'First task: fix auth. Second task: fix billing.');
    const seg2 = ownerChatSeg('u2', 'Also update README.');

    const scoped = scopeOwnerSegments(
      [thirdPartySeg, seg1, seg2],
      ['fix billing.', 'fix auth.', 'fix auth.'],
    );
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.text).toBe('fix auth.\nfix billing.');
    expect(scoped[0]?.source).toEqual({
      kind: 'chat',
      threadId: 'th-1',
      messageId: 'u1',
      span: 'quote',
    });

    expect(() => scopeOwnerSegments([thirdPartySeg, seg1], ['third party only text'])).toThrow(
      HttpError,
    );
    expect(() => scopeOwnerSegments([seg1], ['nonexistent quote'])).toThrow(HttpError);
  });

  it('inherits attachment token lines when all non-attachment lines are quoted and resolves by label', () => {
    const tokenLine = formatAttachmentToken('spec.pdf', 'team1/att1.pdf');
    const seg = ownerChatSeg('u3', `Review this spec\n${tokenLine}`);
    const scoped = scopeOwnerSegments([seg], ['Review this spec']);
    expect(scoped[0]?.text).toBe(`Review this spec\n${tokenLine}`);

    const byLabel = scopeOwnerSegments([seg], ['![spec.pdf](attachment:wrong/att1.pdf)']);
    expect(byLabel[0]?.text).toBe(tokenLine);
  });
});
