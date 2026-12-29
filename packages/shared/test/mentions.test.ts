import { describe, expect, test } from 'vitest';
import { derivePlaceholderTitle } from '../src/protocol/task-meta.js';
import {
  MENTION_KINDS,
  mentionPieces,
  mentionsAsText,
  mentionsIn,
  mentionToken,
  parseMentionLink,
} from '../src/tools/mentions.js';

describe('mentions in text', () => {
  test.each(MENTION_KINDS)('a %s survives being written and read back', (kind) => {
    const mention = { kind, id: 'gw/llama 4(100%)', label: 'a]b\\c' };
    expect(mentionPieces(`用 ${mentionToken(mention)} 看`)).toEqual([
      { text: '用 ' },
      { mention },
      { text: ' 看' },
    ]);
  });

  test('pictures and plain links are not mentions', () => {
    const text = '![a](attachment:x) [b](https://example.com) ![c](model:gw/m)';
    expect(mentionPieces(text)).toEqual([{ text }]);
  });

  test('the same one named twice counts once', () => {
    const text = '[Fast](model:gw/fast) 再用 [Fast](model:gw/fast) 和 [Deep](model:gw/deep)';
    expect(mentionsIn(text, 'model').map((mention) => mention.id)).toEqual(['gw/fast', 'gw/deep']);
    expect(mentionsIn(text, 'project')).toEqual([]);
  });

  test('a title made from the text reads as names', () => {
    const text = '让 [Deep](model:gw/deep) 看 [cairn](project:p1)';
    expect(mentionsAsText(text)).toBe('让 @Deep 看 @cairn');
    expect(derivePlaceholderTitle(text)).toBe('让 @Deep 看 @cairn');
  });

  test('parseMentionLink parses mention URLs and ignores non-mention links', () => {
    expect(parseMentionLink('todo:t1', 'Fix login')).toEqual({
      kind: 'todo',
      id: 't1',
      label: 'Fix login',
    });
    expect(parseMentionLink('model:gw/llama%204%28100%25%29', 'Llama')).toEqual({
      kind: 'model',
      id: 'gw/llama 4(100%)',
      label: 'Llama',
    });
    expect(parseMentionLink('https://example.com', 'Docs')).toBeNull();
    expect(parseMentionLink('attachment:x', 'File')).toEqual({
      kind: 'attachment',
      id: 'x',
      label: 'File',
    });
    expect(parseMentionLink('todo:', 'Empty')).toBeNull();
    expect(parseMentionLink('todo:bad id', 'Space')).toBeNull();
  });
});
