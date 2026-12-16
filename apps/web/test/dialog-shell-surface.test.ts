import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@base-ui/react/dialog', () => {
  const passThrough =
    (tag: string, extra?: Record<string, unknown>) =>
    ({
      children,
      initialFocus: _initialFocus,
      finalFocus: _finalFocus,
      keepMounted: _keepMounted,
      forceRender,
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
    }) => {
      const attrs = forceRender === true ? { ...extra, ...rest, 'data-force-render': 'true' } : { ...extra, ...rest };
      if (render !== undefined) {
        return createElement(tag, attrs, render, children);
      }
      return createElement(tag, attrs, children);
    };

  const Dialog = {
    Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
      open ? createElement('div', { 'data-mock-dialog-root': 'true' }, children) : null,
    Trigger: passThrough('button'),
    Portal: ({ children }: { children?: ReactNode }) => children ?? null,
    Backdrop: passThrough('div'),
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
    }) => {
      if (render !== undefined) {
        return createElement(render.type, { ...render.props, ...rest }, children);
      }
      return createElement('button', rest, children);
    },
  };
  return { Dialog };
});

import { Button } from '../src/components/ui/button.js';
import {
  DIALOG_BODY_CLS,
  DIALOG_CLOSE_CLS,
  DIALOG_FACE,
  DIALOG_FOOT_CLS,
  DIALOG_HEAD_CLS,
  DIALOG_PANEL_CLS,
  DialogShell,
} from '../src/components/ui/dialog-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { RouteDialog } from '../src/overlay/route-dialog.js';
import * as remoteAccess from '../src/routes/remote-access-page.js';

function renderWithLocale(locale: 'zh' | 'en', child: ReactNode): string {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(QueryClientProvider, { client: qc, children: child }),
    }),
  );
}

function classListForSlot(html: string, attr: string, value: string): string[] {
  const pattern = new RegExp(`[^>]*${attr}="${value}"[^>]*`);
  const tag = pattern.exec(html)?.[0];
  expect(tag, `missing element with ${attr}="${value}"`).toBeDefined();
  const classMatch = /class="([^"]*)"/.exec(tag ?? '');
  return (classMatch?.[1] ?? '').split(/\s+/).filter(Boolean);
}

describe('DialogShell paper elevation and 4px-grid breathing padding', () => {
  it('renders standard floating cards with bg-popover, the Rex popover edge (--popover-edge), ring-0, and 24px side padding while keeping bare on bg-dialog-surface', () => {
    expect(DIALOG_PANEL_CLS).toContain('bg-popover');
    expect(DIALOG_PANEL_CLS).toContain('shadow-(--popover-edge)');
    expect(DIALOG_PANEL_CLS).toContain('rounded-(--radius-card)');
    expect(DIALOG_PANEL_CLS).toContain('ring-0');
    expect(DIALOG_FACE).toContain('bg-dialog-surface');
    expect(DIALOG_FACE).toContain('shadow-(--popover-edge)');
    expect(DIALOG_HEAD_CLS).toContain('pt-6');
    expect(DIALOG_HEAD_CLS).toContain('pr-14');
    expect(DIALOG_HEAD_CLS).toContain('pl-6');
    expect(DIALOG_CLOSE_CLS).toContain('top-5');
    expect(DIALOG_CLOSE_CLS).toContain('right-5');
    expect(DIALOG_BODY_CLS).toContain('px-6');
    expect(DIALOG_BODY_CLS).toContain('pt-5');
    expect(DIALOG_BODY_CLS).toContain('pb-6');
    expect(DIALOG_FOOT_CLS).toContain('px-6');
    expect(DIALOG_FOOT_CLS).toContain('pt-3');
    expect(DIALOG_FOOT_CLS).toContain('pb-6');

    const floatingHtml = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        title: '配对',
        onClose: () => {},
        hint: '提示',
        footer: createElement(Button, null, '保存'),
        children: createElement('div', null, '正文'),
      }),
    );
    const panelClasses = classListForSlot(floatingHtml, 'data-slot', 'dialog-content');
    expect(panelClasses).toContain('bg-popover');
    expect(panelClasses).toContain('shadow-(--popover-edge)');
    expect(panelClasses).toContain('ring-0');
    expect(panelClasses).not.toContain('ring-1');
    expect(panelClasses).not.toContain('bg-dialog-surface');

    const headClasses = classListForSlot(floatingHtml, 'data-testid', 'dialog-head');
    expect(headClasses).toContain('pt-6');
    expect(headClasses).toContain('pr-14');
    expect(headClasses).toContain('pl-6');

    const bodyClasses = classListForSlot(floatingHtml, 'data-testid', 'dialog-body');
    expect(bodyClasses).toContain('px-6');
    expect(bodyClasses).toContain('pt-5');
    expect(bodyClasses).toContain('pb-2');

    const footClasses = classListForSlot(floatingHtml, 'data-testid', 'dialog-foot');
    expect(footClasses).toContain('px-6');
    expect(footClasses).toContain('pt-3');
    expect(footClasses).toContain('pb-6');

    const closeClasses = classListForSlot(floatingHtml, 'aria-label', '关闭');
    expect(closeClasses).toContain('top-5');
    expect(closeClasses).toContain('right-5');

    const bodyOnlyHtml = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        title: '只读',
        onClose: () => {},
        children: createElement('div', null, '正文'),
      }),
    );
    const bodyOnlyClasses = classListForSlot(bodyOnlyHtml, 'data-testid', 'dialog-body');
    expect(bodyOnlyClasses).toContain('pb-6');

    const bareHtml = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        bare: true,
        title: '全屏设置',
        onClose: () => {},
        children: createElement('div', null, '内容'),
      }),
    );
    const bareClasses = classListForSlot(bareHtml, 'data-slot', 'dialog-content');
    expect(bareClasses).toContain('bg-dialog-surface');
    expect(bareClasses).toContain('shadow-(--popover-edge)');
    expect(bareClasses).not.toContain('bg-popover');
  });

  it('keeps the route dialog on the same L2 edge with no rule under its header (plan S8, D3)', () => {
    const html = renderWithLocale(
      'zh',
      createElement(RouteDialog, {
        title: '新建项目',
        size: 'form',
        children: createElement('div', null, '内容'),
      }),
    );
    const panelClasses = classListForSlot(html, 'data-slot', 'dialog-content');
    expect(panelClasses).toContain('shadow-(--popover-edge)');
    expect(panelClasses).toContain('rounded-(--radius-card)!');
    const headClasses = classListForSlot(html, 'data-testid', 'route-dialog-head');
    expect(headClasses.some((cls) => cls.startsWith('border-'))).toBe(false);
  });

  it('opens the ⌘K viewport in one frame: no enter animation and no exit transition to wait for', () => {
    const html = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        viewportRoot: true,
        title: '搜索',
        onClose: () => {},
        children: createElement('div', null, '面板'),
      }),
    );
    const rootClasses = classListForSlot(html, 'data-slot', 'dialog-content').join(' ');
    expect(rootClasses).not.toMatch(/animate-in|fade-in|zoom-in|transition:opacity/);
    const backdropClasses = classListForSlot(html, 'data-slot', 'dialog-overlay').join(' ');
    expect(backdropClasses).not.toMatch(/animate-in|fade-in/);
  });

  it('force-renders a dimming backdrop on a nested dialog and avoids duplicate backdrops on stacked dialogs', () => {
    const nestedHtml = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        bare: true,
        title: '设置',
        onClose: () => {},
        children: createElement(DialogShell, {
          title: '添加服务商',
          onClose: () => {},
          children: createElement('div', null, '表单'),
        }),
      }),
    );
    const overlays = nestedHtml.match(/<div[^>]*data-slot="dialog-overlay"[^>]*>/g) ?? [];
    expect(overlays).toHaveLength(2);
    expect(overlays[1]).toContain('data-force-render="true"');
    expect(overlays[1]).not.toContain('data-clear');

    const stackedHtml = renderWithLocale(
      'zh',
      createElement(DialogShell, {
        title: '连接 GitHub',
        stacked: true,
        onClose: () => {},
        children: createElement('div', null, '步骤'),
      }),
    );
    const stackedOverlays = stackedHtml.match(/<div[^>]*data-slot="dialog-overlay"[^>]*>/g) ?? [];
    expect(stackedOverlays).toHaveLength(1);
    expect(stackedOverlays[0]).toContain('data-force-render="true"');
  });
});

describe('PairingDialog direction-1 polish', () => {
  it('renders a solid primary button, footer hint, an unframed QR code, and single-line truncated origin pill without break-all', () => {
    const PairingDialog = (remoteAccess as Record<string, unknown>).PairingDialog as
      | ((props: {
          pairing: { code: string; expiresAt: number };
          candidates: Array<{ origin: string; source: 'page' }>;
          environmentId: string;
          signalUrl?: string | null;
          signalToken?: string | null;
          onClose: () => void;
        }) => ReactNode)
      | undefined;
    expect(PairingDialog, 'PairingDialog must be exported for direct verification').toBeTypeOf(
      'function',
    );

    const signalOrigin = 'wss://cairn-relay-prod.example-team.workers.dev';
    const zhHtml = renderWithLocale(
      'zh',
      createElement(PairingDialog!, {
        pairing: { code: 'ABCD-1234', expiresAt: Date.now() + 300_000 },
        candidates: [{ origin: 'http://127.0.0.1:8787', source: 'page' }],
        environmentId: 'env-123',
        signalUrl: signalOrigin,
        signalToken: 'token-123',
        onClose: () => {},
      }),
    );

    const footHtml = /<div data-testid="dialog-foot"[\s\S]*?<\/div><\/div>/.exec(zhHtml)?.[0] ?? '';
    expect(footHtml).toContain('5 分钟内有效，只能用一次。');
    expect(footHtml).toContain('data-variant="primary"');
    expect(footHtml).not.toContain('data-variant="secondary"');
    expect(footHtml).toContain('复制链接');

    // The code stands alone, its own light square and quiet zone, with no frame drawn around it.
    expect(zhHtml).not.toContain('rounded-xl border border-border bg-(--qr-light) p-3');
    expect(zhHtml).toMatch(/<div class="flex flex-col items-center gap-3"><svg[^>]*data-testid="pair-qr"/);

    expect(zhHtml).not.toContain('break-all');
    expect(zhHtml).toContain(`title="${signalOrigin}"`);
    expect(zhHtml).toContain('truncate');
    expect(zhHtml).toContain(
      'rounded-(--radius-control) border border-border bg-card px-2.5 py-1 font-mono text-caption text-content-secondary',
    );
    expect(zhHtml).toContain(`手机将连接到 ${signalOrigin}`);

    const enHtml = renderWithLocale(
      'en',
      createElement(PairingDialog!, {
        pairing: { code: 'ABCD-1234', expiresAt: Date.now() + 300_000 },
        candidates: [{ origin: 'http://127.0.0.1:8787', source: 'page' }],
        environmentId: 'env-123',
        signalUrl: signalOrigin,
        signalToken: 'token-123',
        onClose: () => {},
      }),
    );
    expect(enHtml).toContain('Valid for 5 minutes, works once.');
    expect(enHtml).toContain('Copy link');
    expect(enHtml).toContain(`Your phone will connect to ${signalOrigin}`);
  });
});
