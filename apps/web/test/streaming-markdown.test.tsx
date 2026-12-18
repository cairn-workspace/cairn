import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDom } from './mini-dom.js';

const segmentRenders = vi.hoisted(() => new Map<string, number>());

vi.mock('../src/detail/segments.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/detail/segments.js')>();
  return {
    ...actual,
    Segments: (props: Parameters<typeof actual.Segments>[0]) => {
      const key = props.segments.map((segment) => segment.text).join('');
      segmentRenders.set(key, (segmentRenders.get(key) ?? 0) + 1);
      return actual.Segments(props);
    },
  };
});

import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { chatBubbleGroups, mayContainUnbubbledBlock, streamingBubbleGroups } from '../src/lib/markdown.js';

const REPLY = [
  '# 排查结果',
  '',
  '先看**服务端**派发，再看客户端的 `commit` 次数。',
  '',
  '- 第一点：派发耗时',
  '- 第二点：首 token',
  '',
  '1. 打开设置',
  '2. 选择模型',
  '',
  '> 引用一段说明',
  '',
  '| 阶段 | 耗时 |',
  '|---|---|',
  '| 派发 | 12 ms |',
  '',
  '```ts',
  'const a = 1;',
  '```',
  '',
  '标题',
  '---',
  '',
  'para',
  '#abc 不是标题',
  '',
  '[链接](https://example.com) 和 https://example.com/a/b 收尾。',
  '',
  '- 外层',
  '  - 内层一',
  '  - 内层二',
  '',
  '- 松散项',
  '',
  '  续行',
  '> 引用',
  '懒续行',
  '',
  '<details><summary>细节</summary>',
  '',
  '内容',
  '</details>',
  '',
  '***',
  '3. 从三开始',
  '4. 接着',
].join('\n');

describe('a streaming reply', () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    root = null;
    segmentRenders.clear();
  });

  it('parses to the same bubbles as the finished reply at every length', () => {
    for (let end = 1; end <= REPLY.length; end += 1) {
      const prefix = REPLY.slice(0, end);
      expect(streamingBubbleGroups(prefix), JSON.stringify(prefix)).toEqual(chatBubbleGroups(prefix));
    }
  });

  it('links a reference that is defined after it, as soon as the definition arrives', () => {
    const head = '见 [文档][doc] 第二节。\n\n- 一\n- 二\n\n中间一段。\n\n';
    for (const tail of ['[doc]: https://example.com/doc', '[doc]: https://example.com/doc\n\n收尾。']) {
      streamingBubbleGroups(head);
      expect(streamingBubbleGroups(head + tail)).toEqual(chatBubbleGroups(head + tail));
    }
  });

  it('keeps every finished block when more text arrives', () => {
    const first = streamingBubbleGroups('第一段写完了。\n\n- 要点一\n- 要点二\n\n第三段还在写');
    const next = streamingBubbleGroups('第一段写完了。\n\n- 要点一\n- 要点二\n\n第三段还在写，继续');
    expect(next[0]?.blocks[0]).toBe(first[0]?.blocks[0]);
  });

  it('renders a finished block once while the open block keeps growing', () => {
    const { host } = installDom();
    root = createRoot(host as unknown as Element);
    const render = (text: string) =>
      flushSync(() => {
        root?.render(
          h(I18nProvider, {
            initialLocale: 'zh',
            children: h(ChatMarkdown, { text, bubbles: true, streaming: true }),
          }),
        );
      });
    render('第一段写完了。\n\n第二段');
    render('第一段写完了。\n\n第二段还在');
    render('第一段写完了。\n\n第二段还在写');
    expect(segmentRenders.get('第一段写完了。')).toBe(1);
    expect(segmentRenders.get('第二段还在写')).toBe(1);
  });

  it('parses CRLF and lone CR streaming replies identically to the finished reply at every length', () => {
    const crlf = [
      'Alpha line 1',
      'Alpha line 2',
      'Alpha line 3',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
      '',
      'Beta line 1',
      'Beta line 2',
      '',
      'Gamma line 1',
      'Gamma line 2',
      '',
      'Delta final',
    ].join('\r\n');
    for (let end = 1; end <= crlf.length; end += 1) {
      const prefix = crlf.slice(0, end);
      expect(streamingBubbleGroups(prefix), JSON.stringify(prefix)).toEqual(chatBubbleGroups(prefix));
    }

    const loneCr = '第一段\r\r```ts\rconst x = 1;\r```\r\r第二段\r\r第三段';
    for (let end = 1; end <= loneCr.length; end += 1) {
      const prefix = loneCr.slice(0, end);
      expect(streamingBubbleGroups(prefix), JSON.stringify(prefix)).toEqual(chatBubbleGroups(prefix));
    }

    expect(mayContainUnbubbledBlock('intro\r    indented')).toBe(true);
    expect(mayContainUnbubbledBlock('intro\r---')).toBe(true);
  });
});
