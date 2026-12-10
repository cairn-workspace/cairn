import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SidebarProjectRow } from '../src/components/shell/sidebar-project.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';

function renderRow(): string {
  return renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(SidebarProjectRow, {
        name: 'long-archived-project-title-for-width-check',
        archived: '已归档',
      }),
    }),
  );
}

function archivedTagSlice(html: string): string {
  const start = html.lastIndexOf('<svg', html.indexOf('data-slot="archived-tag"'));
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('</svg>', start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end + '</svg>'.length);
}

describe('Sidebar archived badge (S7)', () => {
  it('marks an archived row with a plate-less 16px Archive glyph, never a text pill', () => {
    const html = renderRow();
    const tag = archivedTagSlice(html);
    expect(tag).toContain('size-4');
    expect(tag).not.toContain('rounded-full');
    expect(tag).not.toContain('border');
    expect(tag).not.toContain('已归档');
    expect(html).toContain('aria-description="已归档"');
  });
});
