import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SidePanel } from '../src/components/side-panel.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, installDom, TestEvent } from './mini-dom.js';

afterEach(() => vi.restoreAllMocks());

function openTaskBesideDetails(rowWidth: number) {
  const { host } = installDom();
  Object.assign(window, { innerWidth: 1280 });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(host, 'clientWidth', { value: rowWidth });
  Object.defineProperty(host, 'querySelector', { value: () => null });
  const closed = vi.fn();
  const coordinatorCovered: boolean[] = [];
  const root = createRoot(host as unknown as HTMLElement);
  flushSync(() =>
    root.render(
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(SidePanel, {
        docked: true,
        label: '任务',
        testId: 'docked-task-panel',
        scrimTestId: 'docked-task-scrim',
        onDismiss: closed,
        onFloatingChange: (covered: boolean) => {
          coordinatorCovered.push(covered);
        },
        children: '任务对话',
      }),
      }),
    ),
  );
  const byTestId = (id: string) =>
    descendants(host).find((node) => node.getAttribute('data-testid') === id) ?? null;
  return { root, closed, coordinatorCovered, byTestId };
}

it('a task panel that floats over the Coordinator dims it, takes it out of reach, and closes on a click on the dimmed area', () => {
  const view = openTaskBesideDetails(1190);
  expect(view.byTestId('docked-task-panel')?.getAttribute('data-docked')).toBe('floating');
  const scrim = view.byTestId('docked-task-scrim');
  expect(scrim).not.toBeNull();
  expect(view.coordinatorCovered.at(-1)).toBe(true);
  scrim?.dispatchEvent(new TestEvent('click'));
  expect(view.closed).toHaveBeenCalledTimes(1);
  flushSync(() => view.root.unmount());
  expect(view.coordinatorCovered.at(-1)).toBe(false);
});

it('a task panel with room to dock beside the Coordinator leaves it as it is', () => {
  const view = openTaskBesideDetails(1350);
  expect(view.byTestId('docked-task-panel')?.getAttribute('data-docked')).toBe('');
  expect(view.byTestId('docked-task-scrim')).toBeNull();
  expect(view.coordinatorCovered).toEqual([]);
  flushSync(() => view.root.unmount());
});
