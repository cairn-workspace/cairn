import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as dialogShell from '../src/components/ui/dialog-shell.js';

interface FakeNode {
  attrs: Record<string, string>;
  parent: FakeNode | null;
  closest: (selector: string) => FakeNode | null;
}

function makeFakeEl(attrs: Record<string, string>, parent: FakeNode | null = null): FakeNode {
  const node: FakeNode = {
    attrs,
    parent,
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      let cur: FakeNode | null = node;
      while (cur !== null) {
        for (const p of parts) {
          if (p === '[role="menu"]' && cur.attrs.role === 'menu') return cur;
          const m = p.match(/^\[data-slot="([^"]+)"\]$/);
          if (m && cur.attrs['data-slot'] === m[1]) return cur;
        }
        cur = cur.parent;
      }
      return null;
    },
  };
  return node;
}

describe('DialogShell menu-origin focus restoration (#5746)', () => {
  it('resolves root menu trigger instead of ephemeral submenu item or submenu trigger', () => {
    const resolveOrigin = (dialogShell as Record<string, unknown>).resolveReturnFocusOrigin as
      | ((active: unknown, doc: unknown) => unknown)
      | undefined;
    expect(typeof resolveOrigin).toBe('function');

    const body = makeFakeEl({});
    const rootTrigger = makeFakeEl(
      { 'data-testid': 'sidebar-project-menu', 'data-slot': 'dropdown-menu-trigger', 'aria-haspopup': 'menu', 'aria-expanded': 'true' },
      body,
    );
    const rootMenu = makeFakeEl({ role: 'menu', 'data-slot': 'dropdown-menu-content' }, body);
    const subTrigger = makeFakeEl({ role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': 'true' }, rootMenu);
    const subMenu = makeFakeEl({ role: 'menu', 'data-slot': 'dropdown-menu-sub-content' }, body);
    const newGroupItem = makeFakeEl({ role: 'menuitem', 'data-testid': 'sidebar-project-group-new' }, subMenu);

    const resolved = resolveOrigin?.(newGroupItem, { body, querySelectorAll: () => [subTrigger, rootTrigger] });
    expect(resolved).toBe(rootTrigger);
  });

  it('SidebarProjectMenu wires triggerRef into NameDialog returnFocusTo', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/board/sidebar-project-menu.tsx'), 'utf8');
    expect(src).toContain('returnFocusTo');
    expect(src).toContain('triggerRef');
  });
});
