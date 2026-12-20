import { cloneElement, type ReactElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WindowControls, WindowControlsReserve } from '../src/components/window-controls.js';
import type { DesktopWindowFrameBridge } from '../src/desktop-env.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom, TestEvent, createHostRoot } from './mini-dom.js';

vi.mock('../src/components/icon-tooltip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/icon-tooltip.js')>()),
  IconTooltip: ({
    label,
    trigger,
    children,
  }: {
    label: string;
    trigger: ReactElement<Record<string, unknown>>;
    children: ReactNode;
  }) => cloneElement(trigger, { 'aria-label': label }, children),
}));

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CairnDesktop/windows';

function fakeFrame(maximized = false) {
  const snapListeners = new Set<(kind: 'enter' | 'leave' | 'down' | 'up') => void>();
  const frame = {
    control: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => maximized),
    onMaximizedChange: vi.fn(() => () => {}),
    setSnapTarget: vi.fn(async () => undefined),
    onSnapPointer: vi.fn((listener: (kind: 'enter' | 'leave' | 'down' | 'up') => void) => {
      snapListeners.add(listener);
      return () => snapListeners.delete(listener);
    }),
  } satisfies DesktopWindowFrameBridge;
  const snap = (kind: 'enter' | 'leave' | 'down' | 'up') => {
    for (const listener of snapListeners) listener(kind);
  };
  return { frame, snap };
}

function control(host: ElementNode, name: string): ElementNode | undefined {
  return descendants(host).find((node) => node.getAttribute('data-window-control') === name);
}

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  vi.unstubAllGlobals();
});

describe('WindowControls', () => {
  test('minimize, maximize and close each ask the shell to do it', async () => {
    const { host } = installDom();
    const { frame } = fakeFrame();
    const root = createHostRoot(host);
    flushSync(() =>
      root.render(
        <I18nProvider>
          <WindowControls frame={frame} />
        </I18nProvider>,
      ),
    );
    await settle();
    for (const [name, action] of [
      ['minimize', 'minimize'],
      ['maximize', 'toggle-maximize'],
      ['close', 'close'],
    ] as const) {
      const button = control(host, name);
      expect(button?.getAttribute('aria-label'), name).toBeTruthy();
      flushSync(() => button?.dispatchEvent(new TestEvent('click')));
      expect(frame.control).toHaveBeenLastCalledWith(action);
    }
    flushSync(() => root.unmount());
  });

  test('a maximized window offers restore in place of maximize', async () => {
    const { host } = installDom();
    const { frame } = fakeFrame(true);
    const root = createHostRoot(host);
    flushSync(() =>
      root.render(
        <I18nProvider>
          <WindowControls frame={frame} />
        </I18nProvider>,
      ),
    );
    await settle();
    expect(control(host, 'maximize')).toBeUndefined();
    expect(control(host, 'restore')?.getAttribute('aria-label')).toBe('还原');
    flushSync(() => root.unmount());
  });

  test('the Snap Layouts target over maximize is placed on mount, paints its hover and press, and goes on unmount', async () => {
    const { host } = installDom();
    const { frame, snap } = fakeFrame();
    const root = createHostRoot(host);
    flushSync(() =>
      root.render(
        <I18nProvider>
          <WindowControls frame={frame} />
        </I18nProvider>,
      ),
    );
    await settle();
    expect(frame.setSnapTarget).toHaveBeenCalledWith(
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
    );
    flushSync(() => snap('enter'));
    expect(control(host, 'maximize')?.hasAttribute('data-native-hover')).toBe(true);
    flushSync(() => snap('down'));
    expect(control(host, 'maximize')?.hasAttribute('data-pressed')).toBe(true);
    flushSync(() => snap('leave'));
    expect(control(host, 'maximize')?.hasAttribute('data-native-hover')).toBe(false);
    expect(control(host, 'maximize')?.hasAttribute('data-pressed')).toBe(false);
    flushSync(() => root.unmount());
    expect(frame.setSnapTarget).toHaveBeenLastCalledWith(null);
  });
});

describe('WindowControlsReserve', () => {
  test('keeps room for the window controls only in the title row at the window top right', async () => {
    const { host } = installDom();
    vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: WINDOWS_UA });
    (window as unknown as { innerWidth: number }).innerWidth = 1440;
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observers.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const root = createHostRoot(host);
    flushSync(() =>
      root.render(
        <header>
          <WindowControlsReserve />
        </header>,
      ),
    );
    await settle();
    const reserve = descendants(host).find(
      (node) => node.getAttribute('data-slot') === 'window-controls-reserve',
    );
    const head = reserve?.parentElement;
    expect(head).toBeTruthy();
    const box = { top: 8, right: 1432 };
    (head as unknown as { getBoundingClientRect: () => object }).getBoundingClientRect = () => box;
    for (const observer of observers) observer();
    expect(reserve?.hasAttribute('data-at-corner')).toBe(true);

    box.right = 1072;
    for (const observer of observers) observer();
    expect(reserve?.hasAttribute('data-at-corner')).toBe(false);
    flushSync(() => root.unmount());
  });

  test('takes no room outside the Windows app', async () => {
    const { host } = installDom();
    const root = createHostRoot(host);
    flushSync(() =>
      root.render(
        <header>
          <WindowControlsReserve />
        </header>,
      ),
    );
    await settle();
    expect(
      descendants(host).some((node) => node.getAttribute('data-slot') === 'window-controls-reserve'),
    ).toBe(false);
    flushSync(() => root.unmount());
  });
});
