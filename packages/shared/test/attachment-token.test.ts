import { describe, expect, test } from 'vitest';
import {
  ATTACHMENT_TOKEN_LINE,
  extractInlineAttachmentRefs,
  formatAttachmentToken,
  IMAGE_ATTACHMENT_EXTS,
  INLINE_IMAGE_EXTS,
  INLINE_IMAGE_MIME_BY_EXT,
  isImageAttachmentExt,
  normalizeQuestionAttachmentText,
  parseAttachmentTokenLines,
  renderAttachmentTokensToLabels,
  stripAttachmentTokensForQuestion,
} from '../src/protocol/attachment-token.js';
import { sanitizeAskUserQuestions } from '../src/protocol/message.js';

const KEY = 'team_abc/att_xyz123.png';

describe('attachment token contract (#730)', () => {
  test('failure mode 1: web write-side token round-trip -- written is parsed (label/key/ext field by field)', () => {
    const token = formatAttachmentToken('screenshot.png', KEY);
    const refs = parseAttachmentTokenLines(`title\n\n${token}`);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      label: 'screenshot.png',
      key: KEY,
      attachmentId: 'att_xyz123',
      ext: 'png',
    });
  });

  test('failure mode 1: multi-line text with multiple tokens -- parsed line by line, order preserved', () => {
    const text = [
      '标题行',
      '',
      formatAttachmentToken('a.png', 't1/id1.png'),
      '中间普通行',
      formatAttachmentToken('b.jpg', 't1/id2.jpg'),
    ].join('\n');
    const refs = parseAttachmentTokenLines(text);
    expect(refs.map((r) => r.attachmentId)).toEqual(['id1', 'id2']);
    expect(refs[0]?.line).toBe('![a.png](attachment:t1/id1.png)');
  });

  test('failure mode 3: inline form not parsed (mid-sentence / inside code fences), known limitation on record', () => {
    const inline = `看这行 ![x](attachment:${KEY}) 里的图`;
    expect(parseAttachmentTokenLines(inline)).toHaveLength(0);
    const fenced = '```\n![x](attachment:t1/id1.png)\n```';
    expect(parseAttachmentTokenLines(fenced)).toHaveLength(1);
  });

  test('failure mode 3: leading whitespace up to 3 spaces still counts as a whole line (same rule as ATTACHMENT_LINE)', () => {
    expect(parseAttachmentTokenLines('   ![x](attachment:t1/id1.png)')).toHaveLength(1);
    expect(parseAttachmentTokenLines('    ![x](attachment:t1/id1.png)')).toHaveLength(0);
  });

  test('failure mode 2: path-traversal keys never parsed -- ../, absolute paths, multi-segment slashes, empty segments', () => {
    const bad = [
      't1/../id1.png',
      '/etc/passwd.png',
      't1/a/b/id1.png',
      't1//id1.png',
      't1/id1.png/x',
      '../id1.png',
    ];
    for (const key of bad) {
      const text = `![x](attachment:${key})`;
      expect(parseAttachmentTokenLines(text), `key=${key}`).toHaveLength(0);
    }
  });

  test('failure mode 2: key segment charset pinned (recordId alphabet + lowercase extension)', () => {
    expect(parseAttachmentTokenLines('![x](attachment:t1/id-XYZ_9.png)')).toHaveLength(1);
    expect(parseAttachmentTokenLines('![x](attachment:t1/id1.PNG)')).toHaveLength(0);
    expect(parseAttachmentTokenLines('![x](attachment:t1/id1.excalidraw)')).toHaveLength(1);
    expect(parseAttachmentTokenLines('![x](attachment:t1/id1.toolongexts)')).toHaveLength(0);
    expect(parseAttachmentTokenLines('![x](attachment:t1/id1!.png)')).toHaveLength(0);
  });

  test('failure mode 4: image ext vocabulary single source -- inline surface + asset-surface classification', () => {
    expect(INLINE_IMAGE_EXTS).toEqual(['png', 'jpg', 'jpeg', 'gif', 'webp']);
    expect([...IMAGE_ATTACHMENT_EXTS].sort()).toEqual(
      ['avif', 'bmp', 'gif', 'ico', 'jpg', 'jpeg', 'png', 'svg', 'webp'].sort(),
    );
    expect(isImageAttachmentExt('png')).toBe(true);
    expect(isImageAttachmentExt('svg')).toBe(true);
    expect(isImageAttachmentExt('md')).toBe(false);
    expect(isImageAttachmentExt('pdf')).toBe(false);
  });

  test('failure mode 4: ext -> inline mime mapping (jpg normalized to image/jpeg)', () => {
    expect(INLINE_IMAGE_MIME_BY_EXT.png).toBe('image/png');
    expect(INLINE_IMAGE_MIME_BY_EXT.jpg).toBe('image/jpeg');
    expect(INLINE_IMAGE_MIME_BY_EXT.jpeg).toBe('image/jpeg');
    expect(INLINE_IMAGE_MIME_BY_EXT.gif).toBe('image/gif');
    expect(INLINE_IMAGE_MIME_BY_EXT.webp).toBe('image/webp');
    expect(INLINE_IMAGE_MIME_BY_EXT.svg).toBeUndefined();
    expect(INLINE_IMAGE_MIME_BY_EXT.bmp).toBeUndefined();
  });

  test('failure mode 1: ATTACHMENT_TOKEN_LINE row regex consistent with batch parsing', () => {
    const line = '![x](attachment:t1/id1.png)';
    expect(ATTACHMENT_TOKEN_LINE.test(line)).toBe(true);
    expect(ATTACHMENT_TOKEN_LINE.test(`prefix ${line}`)).toBe(false);
  });
});

describe('renderAttachmentTokensToLabels (#757 title surface: bare token -> chip name)', () => {
  test('inline tokens replaced with file names, other text untouched', () => {
    expect(renderAttachmentTokensToLabels('看这个 ![a.png](attachment:t/i.png) 很重要')).toBe(
      '看这个 a.png 很重要',
    );
  });

  test('text without tokens unchanged verbatim', () => {
    expect(renderAttachmentTokensToLabels('修复登录')).toBe('修复登录');
  });

  test('empty label falls back to empty string (caller skips the empty line)', () => {
    expect(renderAttachmentTokensToLabels('![](attachment:t/i.png)')).toBe('');
  });
});

describe('stripAttachmentTokensForQuestion & sanitizeAskUserQuestions', () => {
  test('removes standalone attachment lines and replaces inline attachment tokens with labels', () => {
    const raw = [
      '先看对比图和原型，再选方案：',
      '',
      '![对比图](attachment:t1/compare.png)',
      '',
      '![原型](attachment:t1/proto.html)',
      '',
      '[可点链接](attachment:t1/link.html)',
      '',
      '参考 ![细则](attachment:t1/spec.md) 与 [方案页](attachment:t1/doc.html) 确认。',
    ].join('\n');
    expect(stripAttachmentTokensForQuestion(raw)).toBe(
      '先看对比图和原型，再选方案：\n\n参考 细则 与 方案页 确认。',
    );
  });

  test('sanitizeAskUserQuestions keeps non-empty question fallback and strips tokens in option descriptions', () => {
    const cleaned = sanitizeAskUserQuestions([
      {
        header: '展示方案',
        question: '![对比图](attachment:t1/compare.png)',
        options: [
          {
            label: '方案 A',
            description: '![缩略图](attachment:t1/thumb.png)',
            recommended: true,
          },
          {
            label: '方案 B ![图标](attachment:t1/icon.png)',
            description: '保持简洁\n![图](attachment:t1/b.png)',
          },
          {
            label: '![](attachment:t1/empty.png)',
          },
        ],
      },
    ]);
    expect(cleaned[0]?.question).toBe('对比图');
    expect(cleaned[0]?.options[0]?.description).toBeUndefined();
    expect(cleaned[0]?.options[1]?.label).toBe('方案 B 图标');
    expect(cleaned[0]?.options[1]?.description).toBe('保持简洁');
    expect(cleaned[0]?.options[2]?.label).toBe('展示方案 #3');
    expect(cleaned[0]?.options[2]?.label).not.toContain('](attachment:');
  });

  test('extractInlineAttachmentRefs and normalizeQuestionAttachmentText handle empty targets, empty labels, and deduplication', () => {
    expect(
      extractInlineAttachmentRefs(
        '![img](attachment:t1/a.png) See [empty](attachment:) and [A](attachment:att-1) and [A2](attachment:att-1)',
      ),
    ).toEqual(['att-1']);
    expect(
      normalizeQuestionAttachmentText(
        'Keep [ok](attachment:att-1), drop [](attachment:att-1), ignore [blank](attachment:)',
        (ref) => (ref === 'att-1' ? 'att-1' : null),
      ),
    ).toBe('Keep [ok](attachment:att-1), drop , ignore [blank](attachment:)');
  });
});
