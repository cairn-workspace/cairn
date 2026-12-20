import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { errorWasSurfaced } from '../src/lib/mutation-error-report.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const mockCreateMutate = vi.fn();

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [] }),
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
  DialogShell: ({
    title,
    footer,
    children,
  }: {
    title: string;
    footer?: ReactNode;
    children: ReactNode;
  }) => h('div', { role: 'dialog', 'aria-label': title }, children, footer),
  DIALOG_BUTTON: '',
}));

vi.mock('../src/components/ui/input.js', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    h('input', { ...props, onInput: onChange as ComponentProps<'input'>['onInput'] }),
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
            onSignIn: () => {},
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

describe('McpConnectorDialog global-only add and error reporting', () => {
  it('offers no scope, project or runner choice and submits a global body', () => {
    const container = mountCustomDialog();

    expect(findByTestId(container, 'mcp-scope-project')).toBeUndefined();
    expect(findByTestId(container, 'mcp-project-select')).toBeUndefined();
    clickEl(findByTestId(container, 'mcp-advanced-toggle'));
    expect(findByTestId(container, 'mcp-machine-filter')).toBeUndefined();

    setInputValue(findByTestId(container, 'mcp-url-input'), 'https://mcp.example.com');
    clickEl(findButtonByText(container, '添加'));

    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0]?.[0]).toEqual({
      kind: 'custom',
      slug: 'example',
      label: 'Example',
      url: 'https://mcp.example.com',
    });
  });

  it('shows a stdio launcher error instead of an HTTP URL error on disallowed stdio command 400', () => {
    mockCreateMutate.mockImplementation((_body, opts: { onError?: (err: unknown) => void }) => {
      opts.onError?.(new ApiError(400, 'stdio command "echo" is not an allowed launcher'));
    });
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    const cmdInput = findByTestId(container, 'mcp-command-input');
    setInputValue(cmdInput, 'echo');

    clickEl(findButtonByText(container, '添加'));

    const alertText = descendants(container)
      .filter((node) => node.getAttribute?.('role') === 'alert')
      .map((node) => node.textContent ?? '')
      .join(' ');
    expect(alertText).not.toContain('https://');
    expect(alertText).toContain('启动命令');
  });

  it('names a stdio server after the package it runs, so a second npx server gets its own id', () => {
    const container = mountCustomDialog();
    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'npx');
    setInputValue(findByTestId(container, 'mcp-args-input'), '-y @browsermcp/mcp@latest');
    clickEl(findButtonByText(container, '添加'));
    setInputValue(findByTestId(container, 'mcp-args-input'), '@playwright/mcp@latest --background');
    clickEl(findButtonByText(container, '添加'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'node');
    setInputValue(findByTestId(container, 'mcp-args-input'), '/opt/tools/my-tool.js');
    clickEl(findButtonByText(container, '添加'));

    expect(mockCreateMutate.mock.calls.map((call) => [call[0].slug, call[0].label])).toEqual([
      ['browsermcp', 'browsermcp'],
      ['playwright', 'playwright'],
      ['my-tool', 'my-tool'],
    ]);
  });

  it('takes the id from the name the owner typed', () => {
    const container = mountCustomDialog();
    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'uvx');
    setInputValue(findByTestId(container, 'mcp-args-input'), 'mcp-server-fetch');
    clickEl(findByTestId(container, 'mcp-advanced-toggle'));
    setInputValue(
      descendants(container).find((node) => node.getAttribute('id') === 'mcp-label'),
      'uvx tool',
    );
    clickEl(findButtonByText(container, '添加'));

    expect(mockCreateMutate.mock.calls[0]?.[0]).toMatchObject({ slug: 'uvx-tool', label: 'uvx tool' });
  });

  it('a taken id is explained in the dialog alone, with no second refresh-and-retry toast', () => {
    const taken = new ApiError(409, 'connector playwright already exists');
    mockCreateMutate.mockImplementation((_body, opts: { onError?: (err: unknown) => void }) => {
      opts.onError?.(taken);
    });
    const container = mountCustomDialog();
    clickEl(findByTestId(container, 'mcp-transport-stdio'));
    setInputValue(findByTestId(container, 'mcp-command-input'), 'npx');
    setInputValue(findByTestId(container, 'mcp-args-input'), '@playwright/mcp@latest');
    clickEl(findButtonByText(container, '添加'));

    const alertText = descendants(container)
      .filter((node) => node.getAttribute?.('role') === 'alert')
      .map((node) => node.textContent ?? '')
      .join(' ');
    expect(alertText).toContain('已经被占用');
    expect(errorWasSurfaced(taken)).toBe(true);
  });
});
