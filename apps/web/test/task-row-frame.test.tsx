import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskRow } from '../src/components/thread/task-row.js';
import { I18nProvider } from '../src/i18n/provider.js';

function render(props: Partial<Parameters<typeof TaskRow>[0]>): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TaskRow, {
        title: '重做任务详情的运行区',
        glyph: 'working',
        word: '进行中',
        what: '正在运行',
        where: null,
        age: '3 分钟前',
        waiting: false,
        ...props,
      }),
    }),
  );
}

function classesOf(html: string, slot: string): string[] {
  const tag = new RegExp(`<[a-z]+\\b[^>]*\\bdata-slot="${slot}"[^>]*>`).exec(html)?.[0] ?? '';
  return (/\bclass="([^"]*)"/.exec(tag)?.[1] ?? '').split(/\s+/);
}

const BELOW = createElement('div', { 'data-testid': 'below' }, 'helper rows');

describe('V33: a frame that holds rows below its title line never paints a pill or a row material', () => {
  it('keeps the pill, the hover fill and the selection capsule off the frame of an open, checked row with rows below', () => {
    const html = render({
      below: BELOW,
      open: true,
      check: { label: '选择', checked: true, onCheck: () => {} },
    });
    const frame = classesOf(html, 'task-row-frame');
    expect(frame).not.toContain('rounded-full');
    expect(frame.some((cls) => cls.includes('select-fill') || cls.includes('select-edge'))).toBe(false);
    expect(frame.some((cls) => cls.includes('sidebar-hover'))).toBe(false);
  });

  it('paints the selection capsule and the checked fill on the one-line row it marks', () => {
    const open = classesOf(render({ below: BELOW, open: true }), 'task-row');
    expect(open).toContain('rounded-full');
    expect(open).toContain('bg-(--select-fill)');
    expect(open).toContain('shadow-(--select-edge)');

    const checked = classesOf(
      render({ below: BELOW, check: { label: '选择', checked: true, onCheck: () => {} } }),
      'task-row',
    );
    expect(checked).toContain('bg-(--sidebar-hover)');
  });

  it('lets the title line keep its own hover capsule when rows sit below it', () => {
    const row = classesOf(render({ below: BELOW }), 'task-row');
    expect(row).not.toContain('hover:bg-transparent');
  });
});
