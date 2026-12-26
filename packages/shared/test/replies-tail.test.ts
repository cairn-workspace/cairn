import { describe, expect, it } from 'vitest';
import { createRepliesTailReader } from '../src/protocol/replies-tail.js';

function read(text: string, size = 1) {
  const reader = createRepliesTailReader();
  let visible = '';
  for (let i = 0; i < text.length; i += size) visible += reader.push(text.slice(i, i + size));
  visible += reader.flush();
  return { visible, replies: reader.take() };
}

describe('replies tail of a Coordinator answer', () => {
  it.each([1, 3, 7, 500])('hides the tail and returns its replies in chunks of %i', (size) => {
    expect(read('方案一更稳。\n\n<replies>["就用方案一","先列出风险"]</replies>\n', size)).toEqual({
      visible: '方案一更稳。\n\n',
      replies: ['就用方案一', '先列出风险'],
    });
  });

  it('never shows a character of the tag while it streams', () => {
    const reader = createRepliesTailReader();
    const shown = [...'好。<replies>["继续"]</replies>'].map((char) => reader.push(char)).join('');
    expect(shown).toBe('好。');
  });

  it('keeps ordinary angle brackets, late by at most a few characters', () => {
    const text = 'a < b，用 <repl> 标签，或者 <re';
    expect(read(text)).toEqual({ visible: text, replies: [] });
  });

  it('shows the tag as text when more of the answer follows it', () => {
    const text = '末尾写 <replies>["继续"]</replies> 就行，服务器会拿走它。';
    expect(read(text)).toEqual({ visible: text, replies: [] });
  });

  it('shows a tag that does not hold a list', () => {
    const text = '标签是 <replies>内容</replies>';
    expect(read(text)).toEqual({ visible: text, replies: [] });
  });

  it('keeps the complete replies of a tail that was cut off', () => {
    expect(read('好。<replies>["继续","先看')).toEqual({ visible: '好。', replies: ['继续'] });
    expect(read('好。<replies>[')).toEqual({ visible: '好。', replies: [] });
  });

  it('drops only the replies that cannot be sent', () => {
    expect(
      read(`好。<replies>["${'长'.repeat(81)}","用 [项目名]","继续","再来","第五"]</replies>`)
        .replies,
    ).toEqual(['继续']);
  });

  it('forgets replies when the answer goes on after them', () => {
    const reader = createRepliesTailReader();
    reader.push('先查一下。<replies>["继续"]</replies>');
    reader.flush();
    reader.push('查完了。');
    reader.flush();
    expect(reader.take()).toEqual([]);
  });

  it('streams past a named <replies> mention in a table and still extracts the trailing replies', () => {
    const tablePart =
      '| Scenario | Now |\n|---|---|\n| Names `<replies>` in a table | broken |\n\n';
    const tailPart = '<replies>["Fix it","Explain"]</replies>\n';
    const reader = createRepliesTailReader();
    const streamedBeforeTail = reader.push(tablePart);
    expect(streamedBeforeTail).toBe(tablePart);
    const streamedTail = reader.push(tailPart);
    const flushed = reader.flush();
    expect(streamedBeforeTail + streamedTail + flushed).toBe(tablePart);
    expect(reader.take()).toEqual(['Fix it', 'Explain']);
  });
});
