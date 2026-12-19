import { describe, expect, test } from 'vitest';
import { workspaceFileKey } from '../src/api/workspace-file.js';
import {
  extractChiefStreamMedia,
  extractMarkdownListMedia,
  extractMarkdownMedia,
  normalizeMediaGallery,
  resolveMediaGallery,
} from '../src/board/artifact/media-gallery.js';
import type { GroupedRow } from '../src/coordinator/thread-activity.js';

describe('media-gallery extraction and resolution', () => {
  test('extractMarkdownMedia preserves visual order across attachments, comparisons, inline chips, and workspace files while skipping documents', () => {
    const fileSource = {
      conversationId: 'conv-1',
      messageId: 'msg-1',
      mentions: new Set(['shots/hero.png', 'shots/detail.webp', 'clips/demo.webm', 'docs/readme.md']),
    };
    const markdown = [
      '第一段引用 [报告](attachment:team/report.pdf) 和 `shots/detail.webp` 以及文档 `docs/readme.md`。',
      '',
      '![主图](attachment:team/att-hero.png)',
      '',
      '![对比A](attachment:team/att-a.jpg) ![对比B](attachment:team/att-b.png)',
      '',
      '![运行图](shots/hero.png)',
      '',
      '视频说明请看 clips/demo.webm，还有重复引用的 shots/hero.png 和行内视频 [录像](attachment:team/att-clip.mp4)。',
    ].join('\n');

    const items = extractMarkdownMedia(markdown, fileSource, 'row-1');
    expect(items).toEqual([
      {
        name: 'shots/detail.webp',
        key: workspaceFileKey(fileSource, 'shots/detail.webp'),
        scopeId: 'row-1',
      },
      { name: '主图', key: 'team/att-hero.png', scopeId: 'row-1' },
      { name: '对比A', key: 'team/att-a.jpg', scopeId: 'row-1' },
      { name: '对比B', key: 'team/att-b.png', scopeId: 'row-1' },
      {
        name: 'shots/hero.png',
        key: workspaceFileKey(fileSource, 'shots/hero.png'),
        scopeId: 'row-1',
      },
      {
        name: 'clips/demo.webm',
        key: workspaceFileKey(fileSource, 'clips/demo.webm'),
        scopeId: 'row-1',
      },
      { name: '录像', key: 'team/att-clip.mp4', scopeId: 'row-1' },
    ]);
  });

  test('extractMarkdownMedia allows distinct keys that share a filename and ignores prototype-entry html links', () => {
    const markdown = [
      '[页面原型](attachment:team/proto.html)',
      '',
      '![shot.png](attachment:team/att-1.png)',
      '',
      '![shot.png](attachment:team/att-2.png)',
    ].join('\n');

    expect(extractMarkdownMedia(markdown, null, 'm1')).toEqual([
      { name: 'shot.png', key: 'team/att-1.png', scopeId: 'm1' },
      { name: 'shot.png', key: 'team/att-2.png', scopeId: 'm1' },
    ]);
  });

  test('extractChiefStreamMedia walks user sent attachments, quoted replies, assistant markdown, and streaming text in chronological order', () => {
    const rows: GroupedRow[] = [
      {
        i: 0,
        item: {
          kind: 'user',
          id: 'u1',
          text: '![first.png](attachment:team/att-1.png)\n![spec.pdf](attachment:team/spec.pdf)\n请看第一张',
        },
      },
      {
        i: 1,
        item: {
          kind: 'robot',
          id: 'r1',
          seconds: '1s',
          markdown: '收到，对比如下：\n\n![step1.png](shots/step1.png)\n\n以及音频 [voice.wav](attachment:team/att-voice.wav)',
          workspaceFileLinks: true,
          workspaceFilePaths: ['shots/step1.png'],
        },
      },
      {
        i: 2,
        item: {
          kind: 'user',
          id: 'u2',
          text: '![first.png](attachment:team/att-1.png)\n补充另一条消息里的同文件',
        },
      },
      {
        i: 3,
        item: {
          kind: 'streaming',
          label: '正在回复',
          startedAt: 100,
          text: '![live.png](attachment:team/att-live.png)',
        },
      },
    ];

    const entries = extractChiefStreamMedia(rows, 'conv-9');
    expect(entries).toEqual([
      { name: 'first.png', key: 'team/att-1.png', scopeId: 'u1' },
      {
        name: 'shots/step1.png',
        key: workspaceFileKey({ conversationId: 'conv-9', messageId: 'r1' }, 'shots/step1.png'),
        scopeId: 'r1',
      },
      { name: 'voice.wav', key: 'team/att-voice.wav', scopeId: 'r1' },
      { name: 'first.png', key: 'team/att-1.png', scopeId: 'u2' },
      { name: 'live.png', key: 'team/att-live.png', scopeId: 'live-turn' },
    ]);

    const resolved = resolveMediaGallery(
      entries,
      { name: 'first.png', key: 'team/att-1.png' },
      'u2',
    );
    expect(resolved.index).toBe(3);
    expect(resolved.items).toHaveLength(5);
  });

  test('extractMarkdownListMedia walks OAR stream entries with per-entry scopes', () => {
    const entries = extractMarkdownListMedia([
      { scopeId: '0', markdown: '![a.png](attachment:team/a.png)' },
      { scopeId: '1', markdown: '![note.md](attachment:team/note.md)' },
      { scopeId: '2', markdown: '![b.png](attachment:team/b.png)' },
    ]);
    expect(entries).toEqual([
      { name: 'a.png', key: 'team/a.png', scopeId: '0' },
      { name: 'b.png', key: 'team/b.png', scopeId: '2' },
    ]);
  });

  test('resolveMediaGallery falls back cleanly when target is absent and normalizeMediaGallery filters non-media and clamps index', () => {
    const missing = resolveMediaGallery(
      [{ name: 'a.png', key: 'team/a.png', scopeId: 'm1' }],
      { name: 'b.png', key: 'team/b.png' },
      'm2',
    );
    expect(missing).toEqual({ items: [{ name: 'b.png', key: 'team/b.png' }], index: 0 });

    const clamped = normalizeMediaGallery(
      {
        items: [
          { name: 'doc.pdf', key: 'team/doc.pdf' },
          { name: 'a.png', key: 'team/a.png' },
          { name: 'b.png', key: 'team/b.png' },
        ],
        index: 99,
      },
      { name: 'fallback.png', key: 'team/fallback.png' },
    );
    expect(clamped).toEqual({
      items: [
        { name: 'a.png', key: 'team/a.png' },
        { name: 'b.png', key: 'team/b.png' },
      ],
      index: 1,
    });

    const adjusted = normalizeMediaGallery(
      {
        items: [
          { name: 'doc.pdf', key: 'team/doc.pdf' },
          { name: 'a.png', key: 'team/a.png' },
          { name: 'b.png', key: 'team/b.png' },
        ],
        index: 1,
      },
      { name: 'fallback.png', key: 'team/fallback.png' },
    );
    expect(adjusted).toEqual({
      items: [
        { name: 'a.png', key: 'team/a.png' },
        { name: 'b.png', key: 'team/b.png' },
      ],
      index: 0,
    });
  });
});
