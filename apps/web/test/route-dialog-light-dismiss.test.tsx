import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDom } from './mini-dom.js';

type OpenChangeHandler = (next: boolean, details?: { reason?: string; event?: Event }) => void;

const dialogCapture = vi.hoisted(() => ({
  onOpenChange: undefined as OpenChangeHandler | undefined,
  onBackdropClick: undefined as (() => void) | undefined,
}));

vi.mock('@base-ui/react/dialog', () => {
  const passThrough =
    (tag: string) =>
    ({
      children,
      initialFocus: _initialFocus,
      finalFocus: _finalFocus,
      keepMounted: _keepMounted,
      forceRender: _forceRender,
      render,
      ...rest
    }: {
      children?: ReactNode;
      initialFocus?: unknown;
      finalFocus?: unknown;
      keepMounted?: unknown;
      forceRender?: boolean;
      render?: ReactNode;
      [key: string]: unknown;
    }) =>
      render !== undefined ? h(tag, rest, render, children) : h(tag, rest, children);

  const Dialog = {
    Root: ({
      children,
      open = true,
      onOpenChange,
    }: {
      children?: ReactNode;
      open?: boolean;
      onOpenChange?: OpenChangeHandler;
    }) => {
      dialogCapture.onOpenChange = onOpenChange;
      return open ? h('div', { 'data-mock-dialog-root': 'true' }, children) : null;
    },
    Trigger: passThrough('button'),
    Portal: ({ children }: { children?: ReactNode }) => children ?? null,
    Backdrop: ({
      onClick,
      forceRender: _forceRender,
      ...rest
    }: {
      onClick?: () => void;
      forceRender?: boolean;
      [key: string]: unknown;
    }) => {
      dialogCapture.onBackdropClick = onClick;
      return h('div', { ...rest, onClick });
    },
    Popup: passThrough('div'),
    Title: passThrough('h2'),
    Description: passThrough('p'),
    Close: ({
      render,
      children,
      ...rest
    }: {
      render?: React.ReactElement<{ children?: ReactNode; [key: string]: unknown }>;
      children?: ReactNode;
      [key: string]: unknown;
    }) =>
      render !== undefined
        ? h(render.type, { ...render.props, ...rest }, children)
        : h('button', rest, children),
  };
  return { Dialog };
});

import { DialogShell } from '../src/components/ui/dialog-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { RouteDialog, RouteDialogCloseProvider } from '../src/overlay/route-dialog.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function toContainer(node: unknown): Element {
  if (!(node instanceof Element)) {
    throw new Error('Expected test host to be an Element');
  }
  return node;
}

function setupDom() {
  const env = installDom();
  Object.assign(globalThis.document, { querySelector: () => null });
  if (!('HTMLTextAreaElement' in globalThis)) vi.stubGlobal('HTMLTextAreaElement', class {});
  if (!('HTMLInputElement' in globalThis)) vi.stubGlobal('HTMLInputElement', class {});
  return env;
}

function simulateBackdropClick() {
  dialogCapture.onOpenChange?.(false, { reason: 'outside-press' });
  dialogCapture.onBackdropClick?.();
}

describe('RouteDialog lightDismiss and DialogShell onBackdropClick (#5717)', () => {
  afterEach(() => {
    dialogCapture.onOpenChange = undefined;
    dialogCapture.onBackdropClick = undefined;
  });

  it('keeps RouteDialog open on backdrop click when lightDismiss is false (default)', () => {
    const { host } = setupDom();
    const onClose = vi.fn();
    const root = createRoot(toContainer(host));
    act(() =>
      root.render(
        <I18nProvider initialLocale="zh">
          <RouteDialogCloseProvider value={onClose}>
            <RouteDialog title="新建项目" size="form">
              <div>body</div>
            </RouteDialog>
          </RouteDialogCloseProvider>
        </I18nProvider>,
      ),
    );

    simulateBackdropClick();
    expect(onClose).not.toHaveBeenCalled();

    dialogCapture.onOpenChange?.(false, { reason: 'escape-key' });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('closes RouteDialog once on backdrop click when lightDismiss is true', () => {
    const { host } = setupDom();
    const onClose = vi.fn();
    const root = createRoot(toContainer(host));
    act(() =>
      root.render(
        <I18nProvider initialLocale="zh">
          <RouteDialogCloseProvider value={onClose}>
            <RouteDialog title="用量" size="page" lightDismiss>
              <div>body</div>
            </RouteDialog>
          </RouteDialogCloseProvider>
        </I18nProvider>,
      ),
    );

    simulateBackdropClick();
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('delegates outside-press to onBackdropClick in bare DialogShell instead of calling onClose', () => {
    const { host } = setupDom();
    const onClose = vi.fn();
    const onBackdropClick = vi.fn();
    const root = createRoot(toContainer(host));
    act(() =>
      root.render(
        <I18nProvider initialLocale="zh">
          <DialogShell bare title="Custom" onClose={onClose} onBackdropClick={onBackdropClick}>
            <div>body</div>
          </DialogShell>
        </I18nProvider>,
      ),
    );

    simulateBackdropClick();
    expect(onClose).not.toHaveBeenCalled();
    expect(onBackdropClick).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
