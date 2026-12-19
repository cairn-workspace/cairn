import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';

function renderMarkdown(text: string): string {
  return renderToStaticMarkup(createElement(ChatMarkdown, { text }));
}

describe('bare URL with trailing slash or path stops before CJK prose', () => {
  test.each([
    ['请打开 https://example.com查看详情', 'https://example.com', '查看详情'],
    ['请打开 https://example.com/查看详情', 'https://example.com/', '查看详情'],
    ['见 https://example.com/docs/guide说明，请参考', 'https://example.com/docs/guide', '说明，请参考'],
    ['见 https://example.com/a?b=1查看详情', 'https://example.com/a?b=1', '查看详情'],
    ['https://zh.wikipedia.org/wiki/中文，见上', 'https://zh.wikipedia.org/wiki/中文', '，见上'],
    ['见 https://example.com/search?q=中文，见上', 'https://example.com/search?q=中文', '，见上'],
  ])('%s', (text, href, tail) => {
    const html = renderMarkdown(text);
    expect(html.match(/href="[^"]*"/g)).toEqual([`href="${href}"`]);
    expect(html).toContain(`</a><span>${tail}</span>`);
  });
});
