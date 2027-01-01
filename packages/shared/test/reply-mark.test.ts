import { describe, expect, test } from 'vitest';
import {
  markedParagraph,
  normalizeMarks,
  sanitizeMarks,
  streamingWithMarks,
  withoutMarks,
} from '../src/protocol/reply-mark.js';

describe('the marked sentence of a reply', () => {
  test('is found with the paragraph it is in', () => {
    expect(
      markedParagraph('改好了。\n\n五项都列出。<mark>要不要收成一行？</mark>\n\n截图在成果里'),
    ).toEqual({
      before: '改好了。\n\n',
      paragraph: '五项都列出。<mark>要不要收成一行？</mark>',
      after: '\n\n截图在成果里',
    });
  });

  test('is the first one only', () => {
    const found = markedParagraph(
      '<mark>先定这个</mark>，再看<mark>那个</mark>\n\n<mark>还有</mark>',
    );
    expect(found?.paragraph).toBe('<mark>先定这个</mark>，再看那个');
    expect(found?.after).toBe('\n\n还有');
  });

  test.each([
    ['still being written', '要不要<mark>收成一行'],
    ['in a list', '- <mark>一</mark>\n- 二'],
    ['in a table', '| <mark>a</mark> | b |\n|---|---|'],
    ['in a heading', '## <mark>标题</mark>'],
    ['in code', '用 `<mark>x</mark>` 标记'],
    ['over two paragraphs', '<mark>一\n\n二</mark>'],
    ['empty', '<mark></mark>'],
  ])('is none when %s', (_, text) => {
    expect(markedParagraph(text)).toBeNull();
  });

  test('leaves no tag in plain text, whole or half written, and keeps code', () => {
    expect(withoutMarks('要<mark>收</mark>吗')).toBe('要收吗');
    expect(withoutMarks('要<mark>收')).toBe('要收');
    expect(withoutMarks('要<mar')).toBe('要');
    expect(withoutMarks('1 < 2，`<mark>`')).toBe('1 < 2，`<mark>`');
  });

  test.each([
    ['Markdown', '\\<mark>收成一行？\\</mark>'],
    ['HTML', '&lt;mark&gt;收成一行？&lt;/mark&gt;'],
  ])('reads a tag the model escaped as %s', (_, text) => {
    expect(markedParagraph(text)?.paragraph).toBe('<mark>收成一行？</mark>');
    expect(streamingWithMarks(text)).toBe('<mark>收成一行？</mark>');
    expect(withoutMarks(text)).toBe('收成一行？');
    expect(withoutMarks(`\`${text}\``)).toBe(`\`${text}\``);
  });

  test('keeps mark highlight continuous while streaming without flashing partial tags', () => {
    expect(streamingWithMarks('前文 <ma')).toBe('前文 ');
    expect(streamingWithMarks('前文 <mark>')).toBe('前文 ');
    expect(streamingWithMarks('前文 <mark>重点')).toBe('前文 <mark>重点</mark>');
    expect(streamingWithMarks('前文 <mark>重点</ma')).toBe('前文 <mark>重点</mark>');
    expect(streamingWithMarks('前文 <mark>重点</mark> 后文')).toBe('前文 <mark>重点</mark> 后文');
    expect(streamingWithMarks('前文 <mark>一\n\n二')).toBe('前文 一\n\n二');
    expect(streamingWithMarks('代码 `<mark>未闭合` 正文')).toBe('代码 `<mark>未闭合` 正文');
  });

  test('normalizes escaped, entity-encoded, spaced, and uppercase mark tags outside code', () => {
    const sentence =
      '要不要派单把“PR 监听加定时兜底 + 状态真实显示”从代码层做掉（并入前面查出的第 5 条根因）？ ';
    const backslashEscaped = `\\<mark>${sentence}\\</mark>`;
    expect(normalizeMarks(backslashEscaped)).toBe(`<mark>${sentence}</mark>`);
    expect(markedParagraph(backslashEscaped)).toEqual({
      before: '',
      paragraph: `<mark>${sentence}</mark>`,
      after: '',
    });
    expect(withoutMarks(backslashEscaped)).toBe(sentence);
    expect(streamingWithMarks(`\\<mark>${sentence}`)).toBe(`<mark>${sentence}</mark>`);

    const entityEncoded = `&lt;mark&gt;${sentence}&lt;/mark&gt;`;
    expect(normalizeMarks(entityEncoded)).toBe(`<mark>${sentence}</mark>`);
    expect(markedParagraph(entityEncoded)).toEqual({
      before: '',
      paragraph: `<mark>${sentence}</mark>`,
      after: '',
    });
    expect(withoutMarks(entityEncoded)).toBe(sentence);

    expect(normalizeMarks('<MARK class="x">重点</ mark>')).toBe('<mark>重点</mark>');
    expect(normalizeMarks('<mark >重点</mark >')).toBe('<mark>重点</mark>');
    expect(withoutMarks('尾随 \\<ma')).toBe('尾随 ');
    expect(withoutMarks('尾随 &lt;mar')).toBe('尾随 ');
  });

  test('sanitizeMarks strips stray/unbalanced/empty mark tags while keeping code spans intact', () => {
    expect(sanitizeMarks('孤立 </mark> 结尾')).toBe('孤立  结尾');
    expect(sanitizeMarks('未闭合 <mark>重点')).toBe('未闭合 重点');
    expect(sanitizeMarks('<mark>外层<mark>内层</mark>保留')).toBe('<mark>外层内层</mark>保留');
    expect(sanitizeMarks('空 <mark>   </mark> 标记')).toBe('空     标记');
    expect(sanitizeMarks('<mark>跨段\n\n结束</mark>')).toBe('跨段\n\n结束');
    expect(sanitizeMarks('<mark>把 `watch` 加上？</mark>')).toBe('<mark>把 `watch` 加上？</mark>');
    expect(sanitizeMarks('<mark>`x`</mark>')).toBe('<mark>`x`</mark>');
    expect(sanitizeMarks('代码 `\\<mark>x\\</mark>` 不动')).toBe('代码 `\\<mark>x\\</mark>` 不动');
    expect(sanitizeMarks('```\n\\<mark>x\\</mark>\n```')).toBe('```\n\\<mark>x\\</mark>\n```');
  });

  test('handles pathological backslash and unclosed tag inputs in linear time', () => {
    const start = performance.now();
    const backslashes = '\\'.repeat(50_000);
    expect(normalizeMarks(`${backslashes}text`)).toBe(`${backslashes}text`);
    const unclosedOpen = `<mark ${' '.repeat(50_000)}`;
    expect(normalizeMarks(unclosedOpen)).toBe(unclosedOpen);
    expect(normalizeMarks(`${'\\'.repeat(10_000)}<mark>ok\\</mark>`)).toBe('<mark>ok</mark>');
    expect(withoutMarks(`${backslashes}<ma`)).toBe('');
    expect(streamingWithMarks(`${backslashes}<ma`)).toBe('');
    expect(performance.now() - start).toBeLessThan(500);
  });
});
