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

  it.each([1, 7, 500])(
    'finds the tail of an answer that names the tag earlier, in chunks of %i',
    (size) => {
      const table = '| 内联组件 | `widget` / `<mark>` / `<replies>` | 已渲染 |\n\n其余未触发。\n\n';
      expect(read(`${table}<replies>["试一下选择题","先等任务跑完"]</replies>`, size)).toEqual({
        visible: table,
        replies: ['试一下选择题', '先等任务跑完'],
      });
    },
  );

  it('keeps streaming after the tag is only named', () => {
    const reader = createRepliesTailReader();
    const text = '用 `<replies>` 标签，后面还有很多字。';
    expect(reader.push(text)).toBe(text);
  });

  it('takes the last tail when an unfinished one was shown as an example', () => {
    const shown = '写成 <replies>["…" 这样。\n\n';
    expect(read(`${shown}<replies>["继续"]</replies>`)).toEqual({
      visible: shown,
      replies: ['继续'],
    });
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

  it.each([1, 7, 500])(
    'keeps <replies> and </replies> inside JSON strings without splitting outer tag boundaries (chunk %i)',
    (size) => {
      const body = '已修复解析问题。\n\n';
      const tail = '<replies>["Fix `</replies>` handling","Check `<replies>` edge"]</replies>';
      expect(read(`${body}${tail}`, size)).toEqual({
        visible: body,
        replies: ['Fix </replies> handling', 'Check <replies> edge'],
      });
    },
  );

  it.each([1, 7, 500])(
    'does not let an inline-code unclosed <replies>[" snippet swallow a real tail (chunk %i)',
    (size) => {
      const prose = '注意 inline code 写法 `<replies>["示例"`，下面才是真的尾巴。\n\n';
      expect(read(`${prose}<replies>["继续验证"]</replies>`, size)).toEqual({
        visible: prose,
        replies: ['继续验证'],
      });
    },
  );

  it.each([1, 3, 7, 500])(
    'keeps parsing tail after fenced code containing an odd backtick (chunk %i)',
    (size) => {
      const prose = "```ts\nif (ch === '`') return;\n```\n\n";
      expect(read(`${prose}<replies>["继续"]</replies>`, size)).toEqual({
        visible: prose,
        replies: ['继续'],
      });
    },
  );

  it.each([1, 3, 7, 500])(
    'resets an unclosed stray backtick at a blank line before the tail (chunk %i)',
    (size) => {
      const prose = '注意 ` 符号\n\n';
      expect(read(`${prose}<replies>["继续"]</replies>`, size)).toEqual({
        visible: prose,
        replies: ['继续'],
      });
    },
  );

  it.each([1, 3, 7, 500])(
    'does not let an unclosed quote inside an example tail swallow a real tail across blank lines (chunk %i)',
    (size) => {
      const prose = '写成 <replies>["示例\n\n';
      expect(read(`${prose}<replies>["继续"]</replies>`, size)).toEqual({
        visible: prose,
        replies: ['继续'],
      });
    },
  );

  it('forgets replies when the answer goes on after them', () => {
    const reader = createRepliesTailReader();
    reader.push('先查一下。<replies>["继续"]</replies>');
    reader.flush();
    reader.push('查完了。');
    reader.flush();
    expect(reader.take()).toEqual([]);
  });
});
