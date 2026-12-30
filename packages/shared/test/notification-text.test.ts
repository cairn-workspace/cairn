import { describe, expect, test } from 'vitest';
import { notificationPlainText } from '../src/protocol/notification-text.js';

const BARE = 'fnbTMA5JOTJubLB8IUKF-';
const FULL = 'team-1/att-report.md';

describe('notificationPlainText', () => {
  test('turns attachment tokens into their file name whatever their shape', () => {
    for (const token of [
      `![model-picker-context.html](attachment:${BARE})`,
      `![release-notes.md](attachment:${FULL})`,
      `[release-notes.md](attachment:${FULL})`,
    ]) {
      const body = notificationPlainText(`做好了\n\n${token}`);
      expect(body).not.toContain('attachment:');
      expect(body).not.toContain('![');
      expect(body).not.toContain('](');
    }
    expect(notificationPlainText(`![model-picker-context.html](attachment:${BARE})`)).toBe(
      'model-picker-context.html',
    );
  });

  test('keeps the prose around a token and reads as one block', () => {
    expect(
      notificationPlainText(
        `原型在下面，按 \`1/2/3\` 切换方案。\n\n![model-picker-context.html](attachment:${BARE})`,
      ),
    ).toBe('原型在下面，按 1/2/3 切换方案。\nmodel-picker-context.html');
  });

  test('names a task instead of its reference link', () => {
    expect(notificationPlainText('[#281](todo:tfxnRrc5Ua8bHLNx8bzmE) 已合并，**CI 全绿**。')).toBe(
      '#281 已合并，CI 全绿。',
    );
  });

  test('keeps bracket-link edge behavior while scanning links', () => {
    expect(notificationPlainText('[a[b](attachment:)')).toBe('a[b');
    expect(notificationPlainText('[x](todo:abc)')).toBe('x');
    expect(notificationPlainText('[x](todo:)')).toBe('[x](todo:)');
    expect(notificationPlainText('[](attachment:x)')).toBe('[](attachment:x)');
    expect(notificationPlainText('[docs](https://example.com/guide/long-path)')).toBe(
      '[docs](https://example.com/guide/long-path)',
    );
    expect(notificationPlainText('[bad](todo:abc def)')).toBe('[bad](todo:abc def)');
    expect(notificationPlainText('[#1](todo:a1)[#2](todo:b2)')).toBe('#1#2');
  });

  test('drops heading, list and quote markers', () => {
    expect(notificationPlainText('## 结果\n\n- 一\n* 二\n> 三')).toBe('结果\n一\n二\n三');
  });

  test('leaves plain text alone', () => {
    expect(notificationPlainText('已把 #2 派给小林，预计今天完成。')).toBe(
      '已把 #2 派给小林，预计今天完成。',
    );
    expect(notificationPlainText('')).toBe('');
  });
});
