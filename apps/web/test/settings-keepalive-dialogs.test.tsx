import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/embedded-shell.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

vi.mock('../src/components/segmented.js', () => ({
  SegmentedTabs: ({
    value,
    options,
    onChange,
  }: {
    value: string;
    options: Array<{ value: string; label: string; testId?: string }>;
    onChange: (value: string) => void;
  }) =>
    h(
      'div',
      { 'data-segmented-value': value },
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

vi.mock('../src/components/ui/dialog-shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ui/dialog-shell.js')>();
  return {
    ...actual,
    DialogShell: ({
      open = true,
      title,
      children,
    }: {
      open?: boolean;
      title: string;
      children: ReactNode;
    }) => (open ? h('div', { role: 'dialog', 'aria-label': title }, title) : null),
  };
});

vi.mock('../src/components/ui/alert-dialog-shell.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ui/alert-dialog-shell.js')>();
  return {
    ...actual,
    AlertDialogShell: ({
      open = true,
      title,
      children,
    }: {
      open?: boolean;
      title: string;
      children: ReactNode;
    }) =>
      open
        ? h('div', { role: 'alertdialog', 'aria-label': title }, title)
        : null,
  };
});

vi.mock('../src/components/ui/input.js', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    h('input', { ...props, onInput: onChange as ComponentProps<'input'>['onInput'] }),
}));

vi.mock('../src/components/ui/textarea.js', () => ({
  Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) =>
    h('textarea', { ...props, onInput: onChange as ComponentProps<'textarea'>['onInput'] }),
}));

vi.mock('../src/components/ui/select.js', () => ({
  Select: ({ children }: { children: ReactNode }) => h('div', null, children),
  SelectTrigger: ({ children }: { children: ReactNode }) => h('button', { type: 'button' }, children),
  SelectValue: () => h('span', null),
  SelectContent: ({ children }: { children: ReactNode }) => h('div', null, children),
  SelectItem: ({ children }: { children: ReactNode }) => h('div', null, children),
}));

vi.mock('../src/components/ui/switch.js', () => ({
  Switch: ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (v: boolean) => void }) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onChange: () => {},
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('../src/components/ui/checkbox.js', () => ({
  Checkbox: ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (v: boolean) => void }) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onChange: () => {},
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  return {
    ...actual,
    useImConnections: () => ({ data: { connections: [] }, isSuccess: true, isPending: false, isError: false, error: null, refetch: vi.fn() }),
    useImPairingRequests: () => ({ data: { requests: [] }, isSuccess: true, isPending: false, isError: false, error: null }),
  };
});

import { McpServersPage } from '../src/resources/mcp-servers-page.js';
import { SecretsPage } from '../src/resources/secrets-page.js';
import { SkillsPage } from '../src/resources/skills-page.js';
import { ImConnectionsPage } from '../src/routes/im-page.js';

let root: Root | null = null;

afterEach(() => {
  if (root !== null) {
    flushSync(() => root?.unmount());
    root = null;
  }
});

function mountWithShell(element: ReactNode, opts?: { initialEntry?: string; live?: boolean }) {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const liveValue = {
    live: opts?.live ?? false,
    teamId: opts?.live ? 'team-1' : undefined,
    userName: 'Test',
    user: null,
    instanceQuery: {} as never,
    setLive: () => {},
    retrying: false,
    retry: () => {},
  };
  root = createRoot(Object.assign(host));

  const renderActive = (active: boolean) => {
    flushSync(() => {
      root?.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <LiveDataContext.Provider value={liveValue as never}>
              <MemoryRouter initialEntries={[opts?.initialEntry ?? '/']}>
                <EmbeddedShell.Provider value={{ titleMetaSlot: null, active }}>
                  {element}
                </EmbeddedShell.Provider>
              </MemoryRouter>
            </LiveDataContext.Provider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  };

  renderActive(true);
  return { host, renderActive };
}

function findDialogs(host: ElementNode): ElementNode[] {
  return descendants(host).filter((node) => {
    const role = node.getAttribute('role');
    return role === 'dialog' || role === 'alertdialog';
  });
}

function clickButtonByText(host: ElementNode, pattern: RegExp, index = 0) {
  const matches = descendants(host).filter(
    (node) => node.tagName === 'BUTTON' && pattern.test(node.textContent ?? ''),
  );
  const btn = matches[index];
  if (btn === undefined) {
    const labels = descendants(host)
      .filter((node) => node.tagName === 'BUTTON')
      .map((node) => (node.textContent ?? '').trim());
    throw new Error(`Button matching ${pattern} [${index}] not found. Available: ${JSON.stringify(labels)}`);
  }
  flushSync(() => {
    btn.dispatchEvent(new TestEvent('click'));
  });
}

describe('settings keepalive EmbeddedShell active gating for Portal dialogs', () => {
  it('hides SkillsPage SkillImportDialog when EmbeddedShell becomes inactive', () => {
    const { host, renderActive } = mountWithShell(h(SkillsPage));
    clickButtonByText(host, /导入/);
    expect(findDialogs(host).length).toBeGreaterThan(0);

    renderActive(false);
    expect(findDialogs(host).length).toBe(0);

    renderActive(true);
    expect(findDialogs(host).length).toBeGreaterThan(0);
  });

  it('hides SecretsPage BulkSecretDialog when EmbeddedShell becomes inactive', () => {
    const { host, renderActive } = mountWithShell(h(SecretsPage));
    clickButtonByText(host, /批量添加/);
    expect(findDialogs(host).length).toBeGreaterThan(0);

    renderActive(false);
    expect(findDialogs(host).length).toBe(0);

    renderActive(true);
    expect(findDialogs(host).length).toBeGreaterThan(0);
  });

  it('hides McpServersPage McpConnectorDialog when EmbeddedShell becomes inactive', () => {
    const { host, renderActive } = mountWithShell(h(McpServersPage));
    clickButtonByText(host, /已连接/);
    clickButtonByText(host, /添加/);
    expect(findDialogs(host).length).toBeGreaterThan(0);

    renderActive(false);
    expect(findDialogs(host).length).toBe(0);

    renderActive(true);
    expect(findDialogs(host).length).toBeGreaterThan(0);
  });

  it('hides ImConnectionsPage SlackConnectDialog when EmbeddedShell becomes inactive', () => {
    const { host, renderActive } = mountWithShell(h(ImConnectionsPage), { live: true });
    const slackBtn = descendants(host).find(
      (node) => node.getAttribute('data-testid') === 'im-connect-slack',
    );
    if (slackBtn === undefined) throw new Error('im-connect-slack button not found');
    flushSync(() => {
      slackBtn.dispatchEvent(new TestEvent('click'));
    });
    expect(findDialogs(host).length).toBeGreaterThan(0);

    renderActive(false);
    expect(findDialogs(host).length).toBe(0);

    renderActive(true);
    expect(findDialogs(host).length).toBeGreaterThan(0);
  });
});
