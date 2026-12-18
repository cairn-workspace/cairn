import { describe, expect, test } from 'vitest';
import {
  extractHtmlAttachmentKeys,
  resolveLatestInlineHtml,
} from '../src/detail/inline-html-policy.js';

describe('inline HTML policy', () => {
  test('extractHtmlAttachmentKeys picks only HTML attachments', () => {
    const keys = extractHtmlAttachmentKeys(
      [
        '先看图：',
        '![shot](attachment:team-1/shot.png)',
        '新版：',
        '![原型](attachment:team-1/proto.html)',
        '![spec](attachment:team-1/spec.md)',
        '![mini](attachment:team-1/mini.htm)',
        '![legacy.HTM](attachment:bare-att-htm)',
      ].join('\n\n'),
    );
    expect(keys).toEqual(['team-1/proto.html', 'team-1/mini.htm', 'bare-att-htm']);
  });

  test('keeps latest single-HTML message expanded across follow-up plain text', () => {
    const winner = resolveLatestInlineHtml([
      { id: 'm1', markdown: '![旧版](attachment:team-1/old.html)' },
      { id: 'm2', markdown: '![新版](attachment:team-1/new.html)' },
      { id: 'm3', markdown: '收到，帮我改一下颜色' },
      { id: 'm4', markdown: '好的，正在修改' },
    ]);
    expect(winner).toEqual({ id: 'm2', attachmentKey: 'team-1/new.html' });
  });

  test('collapses all inline previews when latest HTML message contains multiple HTMLs', () => {
    const winner = resolveLatestInlineHtml([
      { id: 'm1', markdown: '![旧单页](attachment:team-1/single.html)' },
      {
        id: 'm2',
        markdown: [
          '三套方案对比：',
          '![方案 A](attachment:team-1/a.html)',
          '![方案 B](attachment:team-1/b.html)',
          '![方案 C](attachment:team-1/c.html)',
        ].join('\n\n'),
      },
      { id: 'm3', markdown: '你看哪套更好？' },
    ]);
    expect(winner).toBeNull();
  });

  test('ignores prototype-entry links and non-HTML attachments', () => {
    const winner = resolveLatestInlineHtml([
      { id: 'm1', markdown: '![主方案](attachment:team-1/main.html)' },
      { id: 'm2', markdown: '[原型入口](attachment:team-1/card.html)' },
      { id: 'm3', markdown: '![报告](attachment:team-1/report.pdf)' },
    ]);
    expect(winner).toEqual({ id: 'm1', attachmentKey: 'team-1/main.html' });
  });
});
