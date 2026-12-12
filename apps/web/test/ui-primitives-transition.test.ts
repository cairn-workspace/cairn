import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Badge } from '../src/components/ui/badge.js';
import { Switch } from '../src/components/ui/switch.js';
import { Tabs, TabsList, TabsTrigger } from '../src/components/ui/tabs.js';

const UI_DIR = resolve(import.meta.dirname, '../src/components/ui');

describe('UI primitives motion hygiene (V24/T6)', () => {
  it('uses no transition-all across src/components/ui', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(UI_DIR)) {
      if (!file.endsWith('.tsx') && !file.endsWith('.ts')) continue;
      const src = readFileSync(resolve(UI_DIR, file), 'utf8');
      if (/\btransition-all\b/.test(src)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('scopes transitions and honors reduced motion on Badge, Switch, and TabsTrigger', () => {
    const badgeHtml = renderToStaticMarkup(h(Badge, null, 'Active'));
    expect(badgeHtml).not.toContain('transition-all');
    expect(badgeHtml).toContain('transition-colors');
    expect(badgeHtml).toContain('motion-reduce:transition-none');

    const switchHtml = renderToStaticMarkup(h(Switch, { 'aria-label': 'Toggle' }));
    expect(switchHtml).not.toContain('transition-all');
    expect(switchHtml).toContain('transition-colors');
    expect(switchHtml).toContain('transition-transform');
    expect(switchHtml).toContain('motion-reduce:transition-none');

    const tabsHtml = renderToStaticMarkup(
      h(Tabs, { defaultValue: 'a' }, h(TabsList, null, h(TabsTrigger, { value: 'a' }, 'Tab A'))),
    );
    expect(tabsHtml).not.toContain('transition-all');
    expect(tabsHtml).toContain('transition-colors');
    expect(tabsHtml).toContain('motion-reduce:transition-none');
    expect(tabsHtml).toContain('motion-reduce:after:transition-none');
  });
});
