import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ComponentProps, createElement as h, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { createHostRoot, descendants, type ElementNode, installDom } from './mini-dom.js';

const mockCreateMutate = vi.fn();
const mockParsePasteAsync = vi.fn();

vi.mock('../src/api/hooks.js', () => ({
  useMachines: () => ({ data: [] }),
  useProjects: () => ({ data: [] }),
  useApiMutations: () => ({
    createMcpConnector: { isPending: false, mutate: mockCreateMutate },
    parseMcpPaste: { isPending: false, mutateAsync: mockParsePasteAsync },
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
          { key: opt.value, type: 'button', 'data-testid': opt.testId, onClick: () => onChange(opt.value) },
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
  Input: (props: ComponentProps<'input'>) => h('input', props),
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
    onCheckedChange?: (checked: boolean) => void;
  }) =>
    h('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': String(Boolean(checked)),
      disabled,
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('../src/components/ui/select.js', () => ({
  Select: ({ children }: { children?: ReactNode }) => h('div', null, children),
  SelectTrigger: ({ children }: { children?: ReactNode }) => h('div', null, children),
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => h('div', null, children),
  SelectItem: ({ children }: { children?: ReactNode }) => h('div', null, children),
}));

import { CustomServerDialog } from '../src/resources/mcp-connector-dialog.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot !== null) {
    act(() => activeRoot?.unmount());
    activeRoot = null;
  }
  mockCreateMutate.mockReset();
  mockParsePasteAsync.mockReset();
});

function reactPropsOf(node: unknown): Record<string, unknown> {
  const obj = node as Record<string, unknown>;
  const key = Object.keys(obj).find((k) => k.startsWith('__reactProps$'));
  return key ? (obj[key] as Record<string, unknown>) : {};
}

function clickNode(node: ElementNode | undefined) {
  expect(node).toBeDefined();
  act(() => (reactPropsOf(node).onClick as () => void)());
}

function changeInput(node: ElementNode | undefined, value: string) {
  expect(node).toBeDefined();
  act(() =>
    (reactPropsOf(node).onChange as (e: { target: { value: string }; currentTarget: { value: string } }) => void)({
      target: { value },
      currentTarget: { value },
    }),
  );
}

function mountDialog() {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const onSignIn = vi.fn();
  const root = createHostRoot(host);
  activeRoot = root;
  act(() =>
    root.render(
      <QueryClientProvider client={qc}>
        <I18nProvider initialLocale="zh">
          <CustomServerDialog live teamId="team-1" onClose={onClose} onSignIn={onSignIn} />
        </I18nProvider>
      </QueryClientProvider>,
    ),
  );
  const byTestId = (id: string) => descendants(host).find((n) => n.getAttribute('data-testid') === id);
  const byId = (id: string) => descendants(host).find((n) => n.getAttribute('id') === id);
  const buttonByText = (text: string) =>
    descendants(host).find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === text);
  return { onClose, onSignIn, byTestId, byId, buttonByText };
}

describe('CustomServerDialog stdio transport ignores and resets useBrowserSignIn (#5751)', () => {
  it('submits stdio connector instead of calling onSignIn after checking browser sign-in in HTTP mode', () => {
    const { onSignIn, byTestId, byId, buttonByText } = mountDialog();
    clickNode(buttonByText('高级设置'));
    clickNode(byId('mcp-use-oauth'));
    expect(byId('mcp-use-oauth')?.getAttribute('aria-checked')).toBe('true');

    clickNode(byTestId('mcp-transport-stdio'));
    expect(byId('mcp-use-oauth')).toBeUndefined();
    changeInput(byTestId('mcp-command-input'), 'npx');
    changeInput(byTestId('mcp-args-input'), '-y @modelcontextprotocol/server-filesystem /tmp');
    clickNode(buttonByText('添加'));

    expect(onSignIn).not.toHaveBeenCalled();
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0]?.[0]).toMatchObject({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    });

    clickNode(byTestId('mcp-transport-http'));
    expect(byId('mcp-use-oauth')?.getAttribute('aria-checked')).toBe('false');
  });

  it('resets useBrowserSignIn when pasting a stdio config into the URL input', async () => {
    mockParsePasteAsync.mockResolvedValue({
      parsed: {
        primary: {
          kind: 'stdio',
          name: 'Filesystem',
          slug: 'filesystem',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        },
      },
    });
    const { onSignIn, byId, buttonByText } = mountDialog();
    clickNode(buttonByText('高级设置'));
    clickNode(byId('mcp-use-oauth'));

    const urlInput = byId('mcp-url');
    expect(urlInput).toBeDefined();
    await act(async () => {
      await (
        reactPropsOf(urlInput).onPaste as (e: {
          clipboardData: { getData: () => string };
          preventDefault: () => void;
        }) => Promise<void>
      )({
        clipboardData: { getData: () => '{"mcpServers":{"filesystem":{"command":"npx"}}}' },
        preventDefault: () => {},
      });
    });

    clickNode(buttonByText('添加'));
    expect(onSignIn).not.toHaveBeenCalled();
    expect(mockCreateMutate).toHaveBeenCalledTimes(1);
    expect(mockCreateMutate.mock.calls[0]?.[0]).toMatchObject({
      kind: 'stdio',
      slug: 'filesystem',
      command: 'npx',
    });
  });
});
