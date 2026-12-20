import { readFileSync } from 'node:fs';
import { DESKTOP_SHELL_USER_AGENT, WINDOWS_DESKTOP_SHELL_USER_AGENT } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  installWindowDrag,
  isWindowDragPoint,
  MAC_DESKTOP_SHELL,
  markDesktopShell,
  syncDesktopFullScreen,
  WINDOWS_DESKTOP_SHELL,
} from '../src/desktop-shell.js';

interface FakeElement {
  className: string;
  attributes: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
}

function fakeRoot() {
  const appended: FakeElement[] = [];
  const root = {
    dataset: {} as Record<string, string>,
    ownerDocument: {
      createElement: (): FakeElement => {
        const element: FakeElement = {
          className: '',
          attributes: {},
          setAttribute: (name, value) => {
            element.attributes[name] = value;
          },
        };
        return element;
      },
      body: { append: (element: FakeElement) => appended.push(element) },
    },
  };
  return { root, appended, element: root as unknown as HTMLElement };
}

const BROWSER_UA = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/156.0 Safari/537.36';

describe('markDesktopShell', () => {
  test('the desktop app user agent marks the root and adds one hidden drag strip', () => {
    const { root, appended, element } = fakeRoot();
    expect(
      markDesktopShell(element, `${BROWSER_UA} Electron/45.2.1 ${DESKTOP_SHELL_USER_AGENT}`),
    ).toBe(true);
    expect(root.dataset.shell).toBe(MAC_DESKTOP_SHELL);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.className).toBe('desktop-drag-strip');
    expect(appended[0]?.attributes['aria-hidden']).toBe('true');
  });

  test('the Windows app user agent marks the root as the Windows shell, which draws its own window controls', () => {
    const { root, appended, element } = fakeRoot();
    const windowsUa = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${WINDOWS_DESKTOP_SHELL_USER_AGENT}`;
    expect(markDesktopShell(element, windowsUa)).toBe(true);
    expect(root.dataset.shell).toBe(WINDOWS_DESKTOP_SHELL);
    expect(appended).toHaveLength(1);
  });

  test('a browser user agent leaves the page untouched', () => {
    const { root, appended, element } = fakeRoot();
    expect(markDesktopShell(element, BROWSER_UA)).toBe(false);
    expect(root.dataset.shell).toBeUndefined();
    expect(appended).toHaveLength(0);
  });
});

describe('syncDesktopFullScreen', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  test('tracks initial fullscreen state and live transitions from cairnDesktop.shell', async () => {
    const listeners = new Set<(fullScreen: boolean) => void>();
    (globalThis as { window?: unknown }).window = {
      cairnDesktop: {
        shell: {
          isFullScreen: async () => true,
          onFullScreenChange: (listener: (fullScreen: boolean) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    };
    const { root, element } = fakeRoot();
    const stop = syncDesktopFullScreen(element);
    await Promise.resolve();
    expect(root.dataset.fullscreen).toBe('');

    for (const listener of listeners) listener(false);
    expect(root.dataset.fullscreen).toBeUndefined();

    for (const listener of listeners) listener(true);
    expect(root.dataset.fullscreen).toBe('');

    stop();
    expect(listeners.size).toBe(0);
  });

  test('clears stale fullscreen marker when shell bridge is unavailable', () => {
    (globalThis as { window?: unknown }).window = {};
    const { root, element } = fakeRoot();
    root.dataset.fullscreen = '';
    const stop = syncDesktopFullScreen(element);
    expect(root.dataset.fullscreen).toBeUndefined();
    stop();
  });
});

describe('isWindowDragPoint', () => {
  type Node = import('../src/desktop-shell.js').DragProbeElement & {
    region?: string;
    beforeRegion?: string;
    attrs?: Record<string, string>;
  };
  const node = (
    parent: Node | null,
    region = '',
    beforeRegion = '',
    extra?: { tagName?: string; attrs?: Record<string, string> },
  ): Node => ({
    parentElement: parent,
    region,
    beforeRegion,
    tagName: extra?.tagName,
    attrs: extra?.attrs,
    getAttribute: (name) => extra?.attrs?.[name] ?? null,
    getBoundingClientRect: () => ({ top: 0 }),
  });
  const read = (el: Node, pseudo?: '::before') => ({
    region: (pseudo ? el.beforeRegion : el.region) ?? '',
    height: '40px',
  });

  test('blank topbar space drags, buttons inside it do not', () => {
    const bar = node(null, 'drag');
    const button = node(bar, 'no-drag');
    const label = node(button);
    expect(isWindowDragPoint(bar, 10, read)).toBe(true);
    expect(isWindowDragPoint(label, 10, read)).toBe(false);
  });

  test('a titlebar overlay pseudo-element drags only inside its height', () => {
    const overlay = node(null, '', 'drag');
    expect(isWindowDragPoint(overlay, 10, read)).toBe(true);
    expect(isWindowDragPoint(overlay, 60, read)).toBe(false);
  });

  test('data-tauri-drag-region="deep" drags non-interactive descendants but never steals clicks from controls', () => {
    const header = node(null, 'drag', '', {
      tagName: 'HEADER',
      attrs: { 'data-tauri-drag-region': 'deep' },
    });
    const title = node(header, 'drag', '', { tagName: 'H1' });
    const button = node(header, 'drag', '', { tagName: 'BUTTON' });
    const buttonIcon = node(button, 'drag', '', { tagName: 'SVG' });
    const tab = node(header, 'drag', '', { tagName: 'DIV', attrs: { role: 'tab' } });
    const combobox = node(header, 'drag', '', { tagName: 'DIV', attrs: { role: 'combobox' } });
    const optedOut = node(header, 'drag', '', {
      tagName: 'DIV',
      attrs: { 'data-tauri-drag-region': 'false' },
    });
    const optedOutChild = node(optedOut, 'drag', '', { tagName: 'SPAN' });

    expect(isWindowDragPoint(header, 16, read)).toBe(true);
    expect(isWindowDragPoint(title, 16, read)).toBe(true);
    expect(isWindowDragPoint(button, 16, read)).toBe(false);
    expect(isWindowDragPoint(buttonIcon, 16, read)).toBe(false);
    expect(isWindowDragPoint(tab, 16, read)).toBe(false);
    expect(isWindowDragPoint(combobox, 16, read)).toBe(false);
    expect(isWindowDragPoint(optedOutChild, 16, read)).toBe(false);
  });

  test('the top drag strip drags only within its strip height and never over interactive controls', () => {
    const root = node(null, '', '', { tagName: 'DIV' });
    const button = node(root, '', '', { tagName: 'BUTTON' });

    expect(isWindowDragPoint(root, 4, read, 8)).toBe(true);
    expect(isWindowDragPoint(root, 12, read, 8)).toBe(false);
    expect(isWindowDragPoint(button, 4, read, 8)).toBe(false);
  });

  test('a dialog overlay drags inside the desktop titlebar band without blocking lower dismiss clicks or dialog controls', () => {
    const overlay = node(null, '', '', {
      tagName: 'DIV',
      attrs: { 'data-slot': 'dialog-overlay' },
    });
    const dialog = node(overlay, '', '', {
      tagName: 'DIV',
      attrs: { 'data-slot': 'dialog-content' },
    });
    const button = node(dialog, '', '', { tagName: 'BUTTON' });

    expect(isWindowDragPoint(overlay, 24, read, 8)).toBe(true);
    expect(isWindowDragPoint(overlay, 43, read, 8)).toBe(true);
    expect(isWindowDragPoint(overlay, 44, read, 8)).toBe(false);
    expect(isWindowDragPoint(overlay, 120, read, 8)).toBe(false);
    expect(isWindowDragPoint(dialog, 24, read, 8)).toBe(false);
    expect(isWindowDragPoint(button, 24, read, 8)).toBe(false);
    expect(isWindowDragPoint(overlay, 24, read, 0)).toBe(false);
  });
});

describe('installWindowDrag', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupWindowDragHarness(
    windowDrag?: () => unknown,
    shell: string = MAC_DESKTOP_SHELL,
    windowFrame?: { control: (action: string) => unknown },
  ) {
    class MockNode {
      parentElement: MockElement | null = null;
    }
    class MockElement extends MockNode {
      attrs = new Map<string, string>();
      region = '';
      constructor(public tagName: string) {
        super();
      }
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      }
      hasAttribute(name: string) {
        return this.attrs.has(name);
      }
      getBoundingClientRect() {
        return { top: 0 };
      }
    }
    vi.stubGlobal('Node', MockNode);
    vi.stubGlobal('Element', MockElement);

    const startDragging = vi.fn().mockResolvedValue(undefined);
    let onMouseDown: ((event: Record<string, unknown>) => void) | undefined;
    let mouseDownCapture = false;
    const html = new MockElement('HTML');
    const htmlWithDataset = Object.assign(html, { dataset: { shell } });
    const mockWindow = {
      ...(windowDrag || windowFrame ? { cairnDesktop: { windowDrag, windowFrame } } : {}),
      __TAURI__: { window: { getCurrentWindow: () => ({ startDragging }) } },
      getComputedStyle: (el: MockElement, pseudo?: string) => ({
        getPropertyValue: (prop: string) =>
          prop === '--app-region' && !pseudo ? el.region : '',
        height: '40px',
      }),
    };
    const doc = {
      documentElement: htmlWithDataset,
      defaultView: mockWindow,
      addEventListener: (
        type: string,
        handler: (event: Record<string, unknown>) => void,
        capture?: boolean,
      ) => {
        if (type === 'mousedown') {
          onMouseDown = handler;
          mouseDownCapture = capture === true;
        }
      },
    };
    installWindowDrag(doc as unknown as Document);
    return { MockNode, MockElement, html, startDragging, onMouseDown, mouseDownCapture };
  }

  test('starts dragging on topbar blank areas and text nodes while preserving buttons, double-click, and fullscreen', () => {
    const { MockNode, MockElement, html, startDragging, onMouseDown, mouseDownCapture } =
      setupWindowDragHarness();
    expect(onMouseDown).toBeTypeOf('function');
    expect(mouseDownCapture).toBe(true);

    const header = new MockElement('HEADER');
    header.attrs.set('data-tauri-drag-region', 'deep');
    header.region = 'drag';
    const title = new MockElement('H1');
    title.parentElement = header;
    const textNode = new MockNode();
    textNode.parentElement = title;
    const button = new MockElement('BUTTON');
    button.parentElement = header;
    const body = new MockElement('MAIN');

    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: false, clientY: 20, target: header });
    expect(startDragging).toHaveBeenCalledTimes(1);

    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: false, clientY: 20, target: textNode });
    expect(startDragging).toHaveBeenCalledTimes(2);

    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: false, clientY: 4, target: body });
    expect(startDragging).toHaveBeenCalledTimes(3);

    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: false, clientY: 20, target: button });
    onMouseDown?.({ button: 0, detail: 2, defaultPrevented: false, clientY: 20, target: header });
    onMouseDown?.({ button: 2, detail: 1, defaultPrevented: false, clientY: 20, target: header });
    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: true, clientY: 20, target: header });
    expect(startDragging).toHaveBeenCalledTimes(3);

    html.attrs.set('data-fullscreen', '');
    onMouseDown?.({ button: 0, detail: 1, defaultPrevented: false, clientY: 20, target: header });
    expect(startDragging).toHaveBeenCalledTimes(3);
  });

  test('uses the native windowDrag bridge when available instead of the async startDragging IPC', () => {
    const windowDrag = vi.fn().mockRejectedValue(new Error('ignored'));
    const { MockElement, startDragging, onMouseDown, mouseDownCapture } =
      setupWindowDragHarness(windowDrag);
    expect(mouseDownCapture).toBe(true);

    const header = new MockElement('HEADER');
    header.attrs.set('data-tauri-drag-region', 'deep');
    header.region = 'drag';
    const button = new MockElement('BUTTON');
    button.parentElement = header;

    const btnEvent = {
      button: 0,
      detail: 1,
      defaultPrevented: false,
      clientY: 20,
      target: button,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    onMouseDown?.(btnEvent);
    expect(windowDrag).not.toHaveBeenCalled();
    expect(btnEvent.preventDefault).not.toHaveBeenCalled();
    expect(btnEvent.stopImmediatePropagation).not.toHaveBeenCalled();

    const dblClickEvent = {
      button: 0,
      detail: 2,
      defaultPrevented: false,
      clientY: 20,
      target: header,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    onMouseDown?.(dblClickEvent);
    expect(windowDrag).not.toHaveBeenCalled();
    expect(dblClickEvent.preventDefault).not.toHaveBeenCalled();
    expect(dblClickEvent.stopImmediatePropagation).not.toHaveBeenCalled();

    const dragEvent = {
      button: 0,
      detail: 1,
      defaultPrevented: false,
      clientY: 20,
      target: header,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    onMouseDown?.(dragEvent);

    expect(dragEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(dragEvent.stopImmediatePropagation).toHaveBeenCalledTimes(1);
    expect(windowDrag).toHaveBeenCalledTimes(1);
    expect(startDragging).not.toHaveBeenCalled();
  });

  test('on Windows a double-click on blank top bar space maximizes or restores the window, as a title bar does', () => {
    const windowDrag = vi.fn();
    const control = vi.fn();
    const { MockElement, onMouseDown } = setupWindowDragHarness(windowDrag, WINDOWS_DESKTOP_SHELL, {
      control,
    });
    const header = new MockElement('HEADER');
    header.attrs.set('data-tauri-drag-region', 'deep');
    header.region = 'drag';
    const button = new MockElement('BUTTON');
    button.parentElement = header;
    const event = (target: unknown, detail: number) => ({
      button: 0,
      detail,
      defaultPrevented: false,
      clientY: 20,
      target,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    });

    onMouseDown?.(event(header, 1));
    expect(windowDrag).toHaveBeenCalledTimes(1);
    onMouseDown?.(event(header, 2));
    expect(control).toHaveBeenCalledWith('toggle-maximize');
    expect(windowDrag).toHaveBeenCalledTimes(1);

    onMouseDown?.(event(button, 2));
    onMouseDown?.(event(header, 3));
    expect(control).toHaveBeenCalledTimes(1);
  });

  test('app.css uses --app-region for all shared desktop topbars with zero dead -webkit-app-region rules', () => {
    const css = readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');
    expect(css).not.toContain('-webkit-app-region');
    expect(css).toContain('.desktop-titlebar-head');
    expect(css).toContain('.page-shell [data-testid="page-topbar"]');
    expect(css).toContain('[data-testid="home-c-pane-buttons"]');
    expect(css).toContain('[data-panel-head]');
    expect(css).toContain('.sidebar-team-row');
  });
});
