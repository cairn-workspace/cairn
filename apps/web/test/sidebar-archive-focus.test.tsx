import { createElement as h, useRef } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  type ArchiveFocusProject,
  buildNeighborOrder,
  captureArchiveFocusIntent,
  resolveArchiveFocusTarget,
  useSidebarArchiveFocus,
} from '../src/board/sidebar-archive-focus.js';
import { installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('sidebar archive focus restoration', () => {
  it('orders fallback neighbors with next first, then previous, then remaining items', () => {
    expect(buildNeighborOrder(['a', 'b', 'c', 'd'], 'b')).toEqual(['c', 'a', 'd']);
    expect(buildNeighborOrder(['a', 'b'], 'b')).toEqual(['a']);
    expect(buildNeighborOrder(['a'], 'a')).toEqual([]);
    expect(buildNeighborOrder(['a', 'b'], 'missing')).toEqual(['a', 'b']);
  });

  it('moves focus to neighboring project row, archived toggle, or new project button when focus drops on archive', () => {
    const { host } = installDom();
    const doc = document as unknown as { activeElement: Element | null; body: Element };
    let record: (kind: 'archive' | 'unarchive', id: string, ordered: readonly string[]) => void =
      () => {};

    function Harness({
      projects,
      showArchivedToggle = true,
    }: {
      projects: readonly ArchiveFocusProject[];
      showArchivedToggle?: boolean;
    }) {
      const sidebarRef = useRef<HTMLElement | null>(null);
      const navRef = useRef<HTMLElement | null>(null);
      record = useSidebarArchiveFocus(sidebarRef, navRef, projects, false);
      const active = projects.filter((p) => p.archivedAt == null);
      const archived = projects.filter((p) => p.archivedAt != null);
      return h(
        'aside',
        { ref: sidebarRef },
        h('a', { 'data-testid': 'sidebar-new-top' }, 'New'),
        h(
          'nav',
          { ref: navRef },
          active.map((p) =>
            h(
              'div',
              { key: p.id, 'data-sidebar-project-id': p.id },
              h('button', { type: 'button', 'data-slot': 'sidebar-project-row' }, p.id),
            ),
          ),
          showArchivedToggle && archived.length > 0
            ? h('button', { type: 'button', 'data-testid': 'sidebar-archived-toggle' }, 'Archived')
            : null,
          archived.map((p) =>
            h(
              'button',
              { key: p.id, type: 'button', 'data-testid': `sidebar-unarchive-${p.id}` },
              p.id,
            ),
          ),
        ),
      );
    }

    const root = createRoot(host as unknown as HTMLElement);
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: null },
            { id: 'mobile', archivedAt: null },
          ],
        }),
      ),
    );

    record('archive', 'mobile', ['demo', 'mobile']);
    doc.activeElement = doc.body;
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: null },
            { id: 'mobile', archivedAt: 100 },
          ],
        }),
      ),
    );
    expect(doc.activeElement?.textContent).toBe('demo');

    record('archive', 'demo', ['demo']);
    doc.activeElement = doc.body;
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: 200 },
            { id: 'mobile', archivedAt: 100 },
          ],
        }),
      ),
    );
    expect(doc.activeElement?.getAttribute('data-testid')).toBe('sidebar-archived-toggle');

    record('unarchive', 'demo', ['demo', 'mobile']);
    doc.activeElement = doc.body;
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: null },
            { id: 'mobile', archivedAt: 100 },
          ],
        }),
      ),
    );
    expect(doc.activeElement?.getAttribute('data-testid')).toBe('sidebar-unarchive-mobile');

    record('unarchive', 'mobile', ['mobile']);
    doc.activeElement = doc.body;
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: null },
            { id: 'mobile', archivedAt: null },
          ],
        }),
      ),
    );
    expect(doc.activeElement?.textContent).toBe('mobile');

    const newButton = host.querySelectorAll('[data-testid="sidebar-new-top"]')[0] ?? null;
    expect(newButton).not.toBeNull();
    newButton!.focus();
    record('archive', 'mobile', ['demo', 'mobile']);
    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: null },
            { id: 'mobile', archivedAt: 300 },
          ],
        }),
      ),
    );
    expect(doc.activeElement).toBe(newButton);

    flushSync(() =>
      root.render(
        h(Harness, {
          projects: [
            { id: 'demo', archivedAt: 400 },
            { id: 'mobile', archivedAt: 300 },
          ],
          showArchivedToggle: false,
        }),
      ),
    );
    const aside = host.querySelectorAll('[data-testid="sidebar-new-top"]')[0]?.parentElement ?? null;
    const fallback = resolveArchiveFocusTarget(
      aside as unknown as HTMLElement | null,
      null,
      captureArchiveFocusIntent('archive', 'demo', ['demo']),
    );
    expect(fallback?.getAttribute('data-testid')).toBe('sidebar-new-top');

    flushSync(() => root.unmount());
  });
});
