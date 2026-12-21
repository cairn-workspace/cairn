import { act, type ReactNode, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostRoot, descendants, installDom, TestEvent } from './mini-dom.js';

vi.mock('../src/api/hooks.js', () => ({
  useSubmitFeedback: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('../src/i18n/provider.js', () => ({
  useI18n: () => ({
    t: (text: string) => text,
    locale: 'zh',
    setLocale: vi.fn(),
  }),
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: '',
  DialogShell: ({
    children,
    footer,
    onClose,
  }: {
    children: ReactNode;
    footer?: ReactNode;
    onClose: () => void;
  }) => (
    <div data-testid="mock-dialog">
      <button type="button" data-testid="mock-shell-close" onClick={onClose}>
        Close
      </button>
      {children}
      {footer}
    </div>
  ),
}));

import { FeedbackDialog } from '../src/components/feedback-dialog.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
});

function Harness() {
  const [open, setOpen] = useState(true);
  const [route, setRoute] = useState('/app?project=demo-web-app');
  const [errorSummary, setErrorSummary] = useState<string | undefined>(undefined);
  return (
    <div>
      <button
        type="button"
        data-testid="reopen-other-project"
        onClick={() => {
          setRoute('/app?project=mobile-notes');
          setOpen(true);
        }}
      >
        Reopen
      </button>
      <button
        type="button"
        data-testid="reopen-with-error"
        onClick={() => {
          setErrorSummary('Connection timed out');
          setOpen(true);
        }}
      >
        ReopenError
      </button>
      <FeedbackDialog
        open={open}
        onClose={() => setOpen(false)}
        route={route}
        errorSummary={errorSummary}
      />
    </div>
  );
}

function readTextareaValue(node: ReturnType<typeof descendants>[number] | undefined): string {
  if (!node) return '';
  const propsKey = Object.keys(node).find((key) => key.startsWith('__reactProps$'));
  const props = propsKey ? (Reflect.get(node, propsKey) as { value?: string }) : undefined;
  return props?.value ?? '';
}

function setTextareaValue(node: ReturnType<typeof descendants>[number], next: string) {
  const propsKey = Object.keys(node).find((key) => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (Reflect.get(node, propsKey) as { onChange?: (event: { target: { value: string } }) => void })
    : undefined;
  act(() => {
    props?.onChange?.({ target: { value: next } });
  });
}

describe('FeedbackDialog draft reset on close (#5587)', () => {
  it('clears cancelled draft when closed via cancel and reopened on another project', () => {
    const { host } = installDom();
    root = createHostRoot(host);
    act(() => {
      root?.render(<Harness />);
    });

    const textarea = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-textarea',
    );
    expect(textarea).toBeDefined();
    setTextareaValue(textarea!, 'Draft from Demo Web App');

    const submitBefore = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-submit',
    );
    expect(submitBefore?.getAttribute('disabled')).toBeNull();

    const cancelBtn = descendants(host).find(
      (node) => node.tagName === 'BUTTON' && node.textContent.trim() === '取消',
    );
    expect(cancelBtn).toBeDefined();
    act(() => {
      cancelBtn!.dispatchEvent(new TestEvent('click'));
    });

    expect(
      descendants(host).find((node) => node.getAttribute('data-testid') === 'feedback-textarea'),
    ).toBeUndefined();

    const reopenBtn = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'reopen-other-project',
    );
    act(() => {
      reopenBtn!.dispatchEvent(new TestEvent('click'));
    });

    const reopenedTextarea = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-textarea',
    );
    const submitAfter = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-submit',
    );
    expect(readTextareaValue(reopenedTextarea)).toBe('');
    expect(submitAfter?.getAttribute('disabled')).not.toBeNull();
  });

  it('uses fresh errorSummary when reopened after closing', () => {
    const { host } = installDom();
    root = createHostRoot(host);
    act(() => {
      root?.render(<Harness />);
    });

    const textarea = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-textarea',
    );
    setTextareaValue(textarea!, 'Stale draft');

    const closeBtn = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'mock-shell-close',
    );
    act(() => {
      closeBtn!.dispatchEvent(new TestEvent('click'));
    });

    const reopenErrBtn = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'reopen-with-error',
    );
    act(() => {
      reopenErrBtn!.dispatchEvent(new TestEvent('click'));
    });

    const reopenedTextarea = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'feedback-textarea',
    );
    expect(readTextareaValue(reopenedTextarea)).toBe('Connection timed out');
  });
});
