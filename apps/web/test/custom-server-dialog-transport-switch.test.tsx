import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const mockCreateMutate = vi.fn();
const mockOnSignIn = vi.fn();

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [] }),
  useProjects: () => ({ data: [] }),
  useApiMutations: () => ({
    createMcpConnector: { isPending: false, mutate: mockCreateMutate },
    parseMcpPaste: { isPending: false, mutateAsync: vi.fn() },
    patchMcpConnector: { isPending: false, mutate: vi.fn() },
    checkMcpConnector: { isPending: false, mutate: vi.fn() },
    deleteMcpConnector: { isPending: false, mutate: vi.fn() },
  }),
}));

vi.mock('../src/components/segmented.js', () => ({
  SegmentedTabs: ({
    options,
    onChange,
  }: {
    options: Array<{ value: string; label: string; testId?: string }>;
    onChange: (value: string) => void;
  }) =>
    h(
      'div',
      null,
      options.map((opt) =>
        h(
          'button',
          {
            key: opt.value,
            type: 'button',
            'data-testid': opt.testId,
            onClick: () => onChange(opt.value),
          },
          opt.label,
        ),
      ),
    ),
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DialogShell: ({ title, footer, children }: { title: string; footer?: ReactNode; children: ReactNode }) =>
    h('div', { role: 'dialog', 'aria-label': title }, children, footer),
  DIALOG_BUTTON: '',
}));

vi.mock('../src/components/ui/input.js', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    h('input', { ...props, onInput: onChange as ComponentProps<'input'>['onInput'] }),
}));

vi.mock('../src/components/ui/checkbox.js', () => ({
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
  }) =>
    h('button', {
      type: 'button',
      id,
      'data-checked': String(Boolean(checked)),
      disabled,
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('../src/components/ui/select.js', () => ({
  Select: ({ children }: { children: ReactNode }) => h('div', null, children),
  SelectTrigger: ({ id, children, ...rest }: { id?: string; children: ReactNode }) =>
    h('button', { type: 'button', id, ...rest }, children),
  SelectValue: () => h('span', null),
  SelectContent: ({ children }: { children: ReactNode }) => h('div', null, children),
  SelectGroup: ({ children }: { children: ReactNode }) => h('div', null, children),
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) =>
    h('div', { 'data-select-item': value }, children),
}));

import { McpConnectorDialog } from '../src/resources/mcp-connector-dialog.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    flushSync(() => {
      root?.unmount();
    });
    root = null;
  }
  mockCreateMutate.mockReset();
  mockOnSignIn.mockReset();
});

function mountCustomDialog(): ElementNode {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(host as unknown as Element);
  flushSync(() => {
    root?.render(
      h(
        QueryClientProvider,
        { client: qc },
        h(I18nProvider, {
          initialLocale: 'zh',
          children: h(McpConnectorDialog, {
            target: { kind: 'custom' },
            live: true,
            teamId: 'team-1',
            onClose: () => {},
            onSignIn: mockOnSignIn,
          }),
        }),
      ),
    );
  });
  return host;
}

function findByTestId(container: ElementNode, id: string): ElementNode | undefined {
  return descendants(container).find((node) => node.getAttribute('data-testid') === id);
}

function findById(container: ElementNode, id: string): ElementNode | undefined {
  return descendants(container).find((node) => node.getAttribute('id') === id);
}

function findByAriaLabel(container: ElementNode, label: string): ElementNode | undefined {
  return descendants(container).find((node) => node.getAttribute('aria-label') === label);
}

function findButtonByText(container: ElementNode, text: string): ElementNode | undefined {
  return descendants(container).find(
    (node) => node.tagName === 'BUTTON' && node.textContent.trim() === text,
  );
}

function clickEl(el: ElementNode | undefined): void {
  expect(el).toBeDefined();
  flushSync(() => {
    el?.dispatchEvent(new TestEvent('click'));
  });
}

function setInputValue(input: ElementNode | undefined, value: string): void {
  expect(input).toBeDefined();
  if (!input) return;
  input.value = value;
  flushSync(() => {
    input.dispatchEvent(new TestEvent('input'));
  });
}

describe('CustomServerDialog transport switching isolation and stdio env validation (#5787)', () => {
  it('isolates HTTP headers from stdio env and hides urlError when switching to stdio', () => {
    const container = mountCustomDialog();

    setInputValue(findByTestId(container, 'mcp-url-input'), 'not-a-valid-url');
    expect(findByTestId(container, 'mcp-url-error')).toBeDefined();

    clickEl(findByTestId(container, 'mcp-advanced-toggle'));
    clickEl(findButtonByText(container, '添加请求头'));
    setInputValue(findById(container, 'mcp-header-name-0'), 'X-Api-Key');
    setInputValue(findByAriaLabel(container, '请求头的值'), 'secret-http');

    clickEl(findByTestId(container, 'mcp-transport-stdio'));

    expect(findByTestId(container, 'mcp-url-error')).toBeUndefined();
    expect(findById(container, 'mcp-header-name-0')).toBeUndefined();

    setInputValue(findByTestId(container, 'mcp-command-input'), 'npx');
    const addBtn = findButtonByText(container, '添加');
    expect(addBtn?.hasAttribute('disabled')).toBe(false);
    clickEl(addBtn);

    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    const payload = mockCreateMutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({ kind: 'stdio', command: 'npx' });
    expect(payload.env).toBeUndefined();

    clickEl(findByTestId(container, 'mcp-transport-http'));
    expect(findByTestId(container, 'mcp-url-error')).toBeDefined();
    expect(findById(container, 'mcp-header-name-0')?.value).toBe('X-Api-Key');
  });

  it('validates stdio env var names and disables submit when invalid', () => {
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'npx');
    clickEl(findByTestId(container, 'mcp-advanced-toggle'));
    clickEl(findButtonByText(container, '添加环境变量'));

    setInputValue(findById(container, 'mcp-header-name-0'), 'BAD-KEY');
    setInputValue(findByAriaLabel(container, '变量值'), 'secret-env');

    const envError = findByTestId(container, 'mcp-env-key-error');
    expect(envError).toBeDefined();
    expect(envError?.textContent).toContain('变量名须以字母或下划线开头');
    expect(findButtonByText(container, '添加')?.hasAttribute('disabled')).toBe(true);

    setInputValue(findById(container, 'mcp-header-name-0'), 'API_KEY');
    expect(findByTestId(container, 'mcp-env-key-error')).toBeUndefined();
    expect(findButtonByText(container, '添加')?.hasAttribute('disabled')).toBe(false);
  });

  it('does not hijack stdio submit when HTTP browser sign-in checkbox was checked', () => {
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-advanced-toggle'));
    clickEl(findById(container, 'mcp-use-oauth'));

    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'npx');
    clickEl(findButtonByText(container, '添加'));

    expect(mockOnSignIn).not.toHaveBeenCalled();
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0]?.[0]).toMatchObject({ kind: 'stdio', command: 'npx' });
  });
});
