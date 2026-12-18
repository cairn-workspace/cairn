import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/api-error.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

const mockCreateMutate = vi.fn();
const mockProjects: Array<{ id: string; name: string; archivedAt: number | null }> = [];

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [] }),
  useProjects: () => ({ data: mockProjects }),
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

vi.mock('../src/components/ui/select.js', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange?: (next: string) => void;
    children: ReactNode;
  }) =>
    h(
      'div',
      {
        'data-mock-select-value': value,
        onClick: () => onValueChange?.(value),
      },
      children,
    ),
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
  mockProjects.length = 0;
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

describe('McpConnectorDialog scope=project picker and error reporting (#5488)', () => {
  it('disables Add and shows empty notice when scope=project and no active projects exist', () => {
    mockProjects.push({ id: 'proj-arch', name: 'Archived Proj', archivedAt: 1700000000000 });
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-scope-project'));

    const urlInput = findByTestId(container, 'mcp-url-input');
    setInputValue(urlInput, 'https://mcp.example.com');

    expect(findByTestId(container, 'mcp-project-empty')).toBeDefined();
    expect(findByTestId(container, 'mcp-project-select')).toBeUndefined();
    const addBtn = findButtonByText(container, '添加');
    expect(addBtn?.hasAttribute('disabled')).toBe(true);
  });

  it('lists only active projects and submits projectId when scope=project', () => {
    mockProjects.push(
      { id: 'proj-arch', name: 'Archived Proj', archivedAt: 1700000000000 },
      { id: 'proj-live', name: 'Live Proj', archivedAt: null },
    );
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-scope-project'));

    expect(findByTestId(container, 'mcp-project-select')).toBeDefined();
    const items = descendants(container)
      .filter((node) => node.getAttribute?.('data-select-item') != null)
      .map((node) => node.getAttribute('data-select-item'));
    expect(items).toEqual(['proj-live']);

    const urlInput = findByTestId(container, 'mcp-url-input');
    setInputValue(urlInput, 'https://mcp.example.com');

    const addBtn = findButtonByText(container, '添加');
    expect(addBtn?.hasAttribute('disabled')).toBe(false);
    clickEl(addBtn);

    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0]?.[0]).toMatchObject({
      kind: 'custom',
      scope: 'project',
      projectId: 'proj-live',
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

  it('shows an archived-project error instead of a slug-conflict error on archived project 409', () => {
    mockProjects.push({ id: 'proj-live', name: 'Live Proj', archivedAt: null });
    mockCreateMutate.mockImplementation((_body, opts: { onError?: (err: unknown) => void }) => {
      opts.onError?.(
        new ApiError(409, 'project proj-live is archived; unarchive it before changing it'),
      );
    });
    const container = mountCustomDialog();

    clickEl(findByTestId(container, 'mcp-scope-project'));
    const urlInput = findByTestId(container, 'mcp-url-input');
    setInputValue(urlInput, 'https://mcp.example.com');

    clickEl(findButtonByText(container, '添加'));

    const alertText = descendants(container)
      .filter((node) => node.getAttribute?.('role') === 'alert')
      .map((node) => node.textContent ?? '')
      .join(' ');
    expect(alertText).toContain('归档');
    expect(alertText).not.toContain('标识已经被占用');
  });
});
