import { describe, expect, it } from 'vitest';
import { createRepliesTailReader, extractRepliesTail } from '../src/protocol/replies-tail.js';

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

  it.each(['suggestedReplies', 'suggested_replies', 'Suggested-Replies', 'suggested replies'])(
    'hides the tail under the name %s, whole and while it streams',
    (name) => {
      const text = `要不要派单？\n\n<${name}>["两件都派单做","都先不动"]</${name}>`;
      const expected = { visible: '要不要派单？\n\n', replies: ['两件都派单做', '都先不动'] };
      expect(read(text, 500)).toEqual(expected);
      expect(read(text)).toEqual(expected);
      const reader = createRepliesTailReader();
      expect([...text].map((char) => reader.push(char)).join('')).toBe('要不要派单？\n\n');
    },
  );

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
    ).toEqual(['继续', '再来', '第五']);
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

  it('forgets replies when the answer goes on after them', () => {
    const reader = createRepliesTailReader();
    reader.push('先查一下。<replies>["继续"]</replies>');
    reader.flush();
    reader.push('查完了。');
    reader.flush();
    expect(reader.take()).toEqual([]);
  });

  it('handles empty strings and escaped quotes around </replies> inside JSON strings', () => {
    const body = 'Done.\n\n';
    const withEmpty = '<replies>["","Use </replies> here","Keep"]</replies>';
    expect(read(body + withEmpty, 500)).toEqual({
      visible: body,
      replies: ['Use </replies> here', 'Keep'],
    });

    const withEscaped = '<replies>["Say \\"</replies>\\" ok","Keep"]</replies>';
    expect(read(body + withEscaped, 500)).toEqual({
      visible: body,
      replies: ['Say "</replies>" ok', 'Keep'],
    });

    const midMessageEscaped = 'Example <replies>["a\\"b"]</replies> trailing prose.';
    expect(read(midMessageEscaped, 500)).toEqual({
      visible: midMessageEscaped,
      replies: [],
    });
  });

  it('tracks JSON string escapes accurately when scanning nested or repeated unclosed <replies> tags', () => {
    const insideString = 'Done.\n\n<replies>["Use \\"<replies>[\\" here","Keep"]';
    expect(read(insideString, 500)).toEqual({
      visible: 'Done.\n\n',
      replies: ['Keep'],
    });

    const afterEscapedQuote = 'Example <replies>["a\\"b" prose\n\n<replies>["Real"]';
    expect(read(afterEscapedQuote, 500)).toEqual({
      visible: 'Example <replies>["a\\"b" prose\n\n',
      replies: ['Real'],
    });

    const afterEmptyString = 'Example <replies>["" prose\n\n<replies>["Real"]';
    expect(read(afterEmptyString, 500)).toEqual({
      visible: 'Example <replies>["" prose\n\n',
      replies: ['Real'],
    });

    const adjacentAfterClosedQuote = 'Example <replies>["a"<replies>["Real"]';
    expect(read(adjacentAfterClosedQuote, 500)).toEqual({
      visible: 'Example <replies>["a"',
      replies: ['Real'],
    });
  });

  it('resets code-fence state across flush and reset for reader reuse', () => {
    const reader = createRepliesTailReader();
    expect(reader.push('Plain text') + reader.flush()).toBe('Plain text');
    expect(reader.take()).toEqual([]);

    const afterPlainFlush = reader.push('Next\n\n<replies>["Yes"]</replies>') + reader.flush();
    expect(afterPlainFlush).toBe('Next\n\n');
    expect(reader.take()).toEqual(['Yes']);

    const afterTailFlush = reader.push('Again\n\n<replies>["Two"]</replies>') + reader.flush();
    expect(afterTailFlush).toBe('Again\n\n');
    expect(reader.take()).toEqual(['Two']);

    reader.reset();
    const afterReset = reader.push('Fresh\n\n<replies>["Three"]</replies>') + reader.flush();
    expect(afterReset).toBe('Fresh\n\n');
    expect(reader.take()).toEqual(['Three']);
  });

  it('recognizes escaped, HTML-entity, uppercase, and whitespace-padded replies tags in batch and 1-char streaming without touching code', () => {
    const cases = [
      {
        raw: '确认根因了。\n\n\\<replies>["派单一起改掉","先看方案"]\\</replies>',
        visible: '确认根因了。\n\n',
        replies: ['派单一起改掉', '先看方案'],
      },
      {
        raw: '确认根因了。\n\n&lt;replies&gt;["派单一起改掉","先看方案"]&lt;/replies&gt;',
        visible: '确认根因了。\n\n',
        replies: ['派单一起改掉', '先看方案'],
      },
      {
        raw: '确认根因了。\n\n<REPLIES >["继续"]</ REPLIES>',
        visible: '确认根因了。\n\n',
        replies: ['继续'],
      },
    ];
    for (const c of cases) {
      expect(read(c.raw, 1)).toEqual({ visible: c.visible, replies: c.replies });
      expect(extractRepliesTail(c.raw)).toMatchObject({
        text: c.visible,
        suggestedReplies: c.replies,
      });
    }

    const codeText =
      '示例 `\\<replies>["保留"]\\</replies>` 和 ```\n&lt;replies&gt;["保留"]&lt;/replies&gt;\n```';
    expect(read(codeText, 1)).toEqual({ visible: codeText, replies: [] });
    expect(extractRepliesTail(codeText)).toMatchObject({
      text: codeText,
      suggestedReplies: [],
    });
  });

  it('filters a 4-item tail before capping so dropping item #1 still preserves the 3 valid items', () => {
    const raw = '准备好了。\n\n<replies>["清空数据库","先看报告","派单改掉","稍后处理"]</replies>';
    expect(extractRepliesTail(raw)).toMatchObject({
      text: '准备好了。\n\n',
      suggestedReplies: ['先看报告', '派单改掉', '稍后处理'],
    });
  });
});
