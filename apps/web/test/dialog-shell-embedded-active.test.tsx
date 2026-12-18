import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';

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
      render !== undefined
        ? createElement(tag, rest, render, children)
        : createElement(tag, rest, children);

  return {
    Dialog: {
      Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
        open ? createElement('div', { 'data-mock-dialog-root': 'true' }, children) : null,
      Trigger: passThrough('button'),
      Portal: ({ children }: { children?: ReactNode }) => children ?? null,
      Backdrop: passThrough('div'),
      Popup: passThrough('div'),
      Title: passThrough('h2'),
      Description: passThrough('p'),
      Close: passThrough('button'),
    },
  };
});

vi.mock('@base-ui/react/alert-dialog', () => {
  const passThrough =
    (tag: string) =>
    ({
      children,
      finalFocus: _finalFocus,
      forceRender: _forceRender,
      render,
      ...rest
    }: {
      children?: ReactNode;
      finalFocus?: unknown;
      forceRender?: boolean;
      render?: ReactNode;
      [key: string]: unknown;
    }) =>
      render !== undefined
        ? createElement(tag, rest, render, children)
        : createElement(tag, rest, children);

  return {
    AlertDialog: {
      Root: ({ children, open = true }: { children?: ReactNode; open?: boolean }) =>
        open ? createElement('div', { 'data-mock-alert-dialog-root': 'true' }, children) : null,
      Trigger: passThrough('button'),
      Portal: ({ children }: { children?: ReactNode }) => children ?? null,
      Backdrop: passThrough('div'),
      Popup: passThrough('div'),
      Title: passThrough('h2'),
      Description: passThrough('p'),
      Close: passThrough('button'),
    },
  };
});

import { AlertDialogShell } from '../src/components/ui/alert-dialog-shell.js';
import { DialogShell } from '../src/components/ui/dialog-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/embedded-shell.js';

function renderInShell(active: boolean | undefined, child: ReactNode): string {
  const content =
    active === undefined
      ? child
      : createElement(
          EmbeddedShell.Provider,
          { value: { titleMetaSlot: null, active } },
          child,
        );
  return renderToStaticMarkup(createElement(I18nProvider, { initialLocale: 'zh', children: content }));
}

describe('DialogShell and AlertDialogShell respect EmbeddedShell active state', () => {
  test('DialogShell hides portal when EmbeddedShell active is false and renders when active', () => {
    const dialog = (
      <DialogShell title="新建技能" open onClose={() => {}}>
        <p>skill-form-body</p>
      </DialogShell>
    );

    expect(renderInShell(undefined, dialog)).toContain('skill-form-body');
    expect(renderInShell(true, dialog)).toContain('skill-form-body');
    expect(renderInShell(false, dialog)).not.toContain('skill-form-body');
    expect(renderInShell(false, dialog)).not.toContain('data-mock-dialog-root');
  });

  test('bare DialogShell hides portal when EmbeddedShell active is false', () => {
    const dialog = (
      <DialogShell title="技能导入" bare open onClose={() => {}}>
        <p>bare-dialog-body</p>
      </DialogShell>
    );

    expect(renderInShell(true, dialog)).toContain('bare-dialog-body');
    expect(renderInShell(false, dialog)).not.toContain('bare-dialog-body');
  });

  test('AlertDialogShell hides portal when EmbeddedShell active is false and renders when active', () => {
    const alert = (
      <AlertDialogShell
        title="删除技能？"
        ariaLabel="删除技能"
        open
        onClose={() => {}}
        footer={<button type="button">删除</button>}
      >
        <p>delete-skill-body</p>
      </AlertDialogShell>
    );

    expect(renderInShell(undefined, alert)).toContain('delete-skill-body');
    expect(renderInShell(true, alert)).toContain('delete-skill-body');
    expect(renderInShell(false, alert)).not.toContain('delete-skill-body');
    expect(renderInShell(false, alert)).not.toContain('data-mock-alert-dialog-root');
  });
});
