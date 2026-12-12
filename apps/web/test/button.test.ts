import { readFileSync } from 'node:fs';
import { cn } from 'cn';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, test } from 'vitest';
import { Button, buttonVariants, rendersLink } from '../src/components/ui/button.js';

const markup = (props: Parameters<typeof Button>[0]) =>
  renderToStaticMarkup(createElement(Button, props));

const appCss = readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');
const themeBlock = appCss.match(/@theme inline \{[\s\S]*?\n\}/)?.[0] ?? '';
const typeKeys = [...themeBlock.matchAll(/^\s*--text-([a-z]+(?:-[a-z]+)*):/gm)].map((m) => m[1]);

describe('ghost icon buttons', () => {
  it.each(['icon', 'icon-xs', 'icon-sm', 'icon-lg'] as const)(
    '%s is flat with no focus halo and a hover background',
    (size) => {
      const cls = buttonVariants({ variant: 'ghost', size });
      expect(cls).toContain('shadow-none');
      expect(cls).toContain('focus-visible:ring-0');
      expect(cls).toContain('hover:bg-(--menu-hover)');
    },
  );

  it.each(['icon', 'icon-sm', 'icon-lg'] as const)('%s is a rounded-square plate', (size) => {
    expect(buttonVariants({ variant: 'ghost', size })).toContain('rounded-(--radius-control)');
  });

  it('keeps the focus halo on text ghost buttons', () => {
    expect(buttonVariants({ variant: 'ghost', size: 'default' })).not.toContain(
      'focus-visible:ring-0',
    );
  });
});

describe('Rex faces (plan D1, D4)', () => {
  it.each(['primary', 'secondary', 'ghost', 'destructive'] as const)(
    'a labelled %s button is a capsule',
    (variant) => {
      for (const size of ['default', 'xs', 'sm', 'lg'] as const) {
        const cls = buttonVariants({ variant, size });
        expect(cls).toContain('rounded-full');
        expect(cls).not.toMatch(/rounded-\[min/);
      }
    },
  );

  it('secondary is the Rex tonal capsule with no hairline; primary is the accent', () => {
    const secondary = buttonVariants({ variant: 'secondary' });
    expect(secondary).toContain('bg-tonal');
    expect(secondary.split(' ')).not.toContain('border-border');
    expect(buttonVariants({ variant: 'primary' })).toContain('bg-primary');
  });

  it('hover and press come from the shared rules, never a per-variant transition or scale', () => {
    for (const variant of ['primary', 'secondary', 'ghost', 'destructive', 'link'] as const) {
      const cls = buttonVariants({ variant });
      expect(cls).not.toMatch(/transition|active:scale|scale-9/);
      expect(cls).not.toContain('hover:bg-primary/');
    }
  });
});

describe('Button', () => {
  it('is a native button by default', () => {
    expect(markup({ children: 'Go' })).toMatch(/^<button[^>]*type="button"/);
  });

  it('keeps a link a link when it renders one, with no button role', () => {
    const html = markup({
      render: createElement('a', { href: '/x' }),
      children: 'Go',
      variant: 'ghost',
    });
    expect(html).toMatch(/^<a[^>]*href="\/x"/);
    expect(html).toContain('data-slot="button"');
    expect(html).toContain('data-variant="ghost"');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain('type="button"');
  });

  it('recognises a router link by its to prop', () => {
    expect(rendersLink(createElement('span', { to: '/x' }))).toBe(true);
  });

  it('does not treat other render targets as links', () => {
    expect(rendersLink(createElement('div'))).toBe(false);
    expect(rendersLink(undefined)).toBe(false);
  });
});

describe('cn keeps Paper type-scale keys', () => {
  test('app.css declares the nine type keys', () => {
    expect(typeKeys).toEqual([
      'greeting',
      'title',
      'body',
      'reply',
      'ui',
      'code',
      'caption',
      'code-block',
      'code-lang',
    ]);
  });

  test.each(typeKeys)('text-%s survives next to a text color', (key) => {
    expect(cn(`text-${key} text-content-secondary`)).toBe(`text-${key} text-content-secondary`);
    expect(cn(`text-${key}`, 'text-(--accent-text)')).toBe(`text-${key} text-(--accent-text)`);
  });

  test.each(typeKeys)('text-%s replaces a default size', (key) => {
    expect(cn('text-xs text-foreground', `text-${key}`)).toBe(`text-foreground text-${key}`);
  });

  test('two type keys dedupe to the later one', () => {
    expect(cn('text-caption', 'text-ui')).toBe('text-ui');
    expect(cn('text-body text-foreground', 'text-title')).toBe('text-foreground text-title');
  });

  test('text-card stays a color beside text-body', () => {
    expect(cn('text-body text-card')).toBe('text-body text-card');
  });

  test('Button className text-ui wins over the size variant', () => {
    const merged = cn(
      buttonVariants({ variant: 'ghost', size: 'xs', className: 'text-ui text-content-secondary' }),
    ).split(' ');
    expect(merged).toContain('text-ui');
    expect(merged).toContain('text-content-secondary');
    expect(merged).not.toContain('text-xs');
    expect(merged).not.toContain('text-sm');
  });
});
