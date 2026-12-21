import type { McpConnectorRecord, SkillRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, ElementNode, installDom, TestEvent, createHostRoot } from './mini-dom.js';

const mockPatchMutate = vi.fn();
const mockCheckMutate = vi.fn();
const mockDeleteMutate = vi.fn();
const mockCreateMutate = vi.fn();
const mockMachines: Array<{ id: string; displayName: string; online: boolean; kind: 'local' | 'attached' }> = [];
const mockSkills: SkillRecord[] = [];
const mockSkillDetails = new Map<
  string,
  { id: string; name: string; description: string | null; fileNames: string[] }
>();
const mockSkillFiles = new Map<string, { path: string; content: string }>();

vi.mock('../src/api/hooks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/hooks.js')>();
  return {
    ...actual,
    useMachines: () => ({ data: mockMachines }),
    useSkills: () => ({
      data: mockSkills,
      isSuccess: true,
      isPending: false,
      isError: false,
      error: null,
    }),
    useArchivedSkills: () => ({ data: [], isSuccess: true }),
    useTeamGlobalInstructions: () => ({ data: undefined, isPending: false, isError: false }),
    useSkillDetail: (_teamId: string | undefined, skillId: string) => ({
      data: mockSkillDetails.get(skillId),
      isSuccess: mockSkillDetails.has(skillId),
      isPending: false,
      error: null,
    }),
    useSkillFile: (
      _teamId: string | undefined,
      skillId: string,
      enabled: boolean,
      filePath: string,
    ) => ({
      data: enabled ? mockSkillFiles.get(`${skillId}::${filePath}`) : undefined,
      isPending: false,
      error: null,
    }),
    useApiMutations: () => ({
      createMcpConnector: { isPending: false, mutate: mockCreateMutate },
      parseMcpPaste: { isPending: false, mutateAsync: vi.fn() },
      patchMcpConnector: { isPending: false, mutate: mockPatchMutate },
      checkMcpConnector: { isPending: false, mutate: mockCheckMutate },
      deleteMcpConnector: { isPending: false, mutate: mockDeleteMutate },
      checkSkillUpdates: { isPending: false, mutate: vi.fn() },
      patchSkillState: { isPending: false, mutate: vi.fn() },
      lockSkill: { isPending: false, mutate: vi.fn() },
      deleteSkill: { isPending: false, mutate: vi.fn() },
      restoreSkill: { isPending: false, mutate: vi.fn() },
      updateSkill: { isPending: false, mutate: vi.fn() },
      refreshSkill: { isPending: false, mutate: vi.fn() },
      importSkill: { isPending: false, mutate: vi.fn() },
      updateGlobalInstructions: { isPending: false, mutate: vi.fn() },
      resolveGlobalInstructionsConflict: { isPending: false, mutate: vi.fn() },
      cleanBrokenSymlinks: { isPending: false, mutate: vi.fn() },
    }),
  };
});

vi.mock('../src/pages/shell.js', () => ({
  PageShell: ({ children }: { children: ReactNode }) => h('div', null, children),
  EmbeddedShell: { Provider: ({ children }: { children: ReactNode }) => children },
}));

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
            'aria-selected': opt.value === value ? 'true' : 'false',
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
      title,
      subtitle,
      footer,
      children,
    }: {
      title: string;
      subtitle?: ReactNode;
      footer?: ReactNode;
      children: ReactNode;
    }) =>
      h(
        'div',
        { role: 'dialog', 'aria-label': title },
        h('h2', null, title),
        subtitle !== undefined ? h('div', { 'data-testid': 'dialog-subtitle' }, subtitle) : null,
        children,
        footer,
      ),
    DIALOG_BUTTON: '',
  };
});

vi.mock('../src/components/ui/input.js', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    h('input', { ...props, onInput: onChange as ComponentProps<'input'>['onInput'] }),
}));

vi.mock('../src/components/ui/checkbox.js', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    id?: string;
    'data-testid'?: string;
    className?: string;
  }) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      'aria-checked': checked ? 'true' : 'false',
      onChange: () => {},
      onClick: () => onCheckedChange?.(!checked),
      ...props,
    }),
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

import { CustomMcpView } from '../src/resources/connect-apps/custom-mcp-view.js';
import { McpConnectorDialog } from '../src/resources/mcp-connector-dialog.js';
import { SkillDetailView } from '../src/resources/skill-detail-view.js';
import { SkillsPage } from '../src/resources/skills-page.js';

let root: Root | null = null;

afterEach(() => {
  if (root) {
    flushSync(() => {
      root?.unmount();
    });
    root = null;
  }
  mockPatchMutate.mockReset();
  mockCheckMutate.mockReset();
  mockDeleteMutate.mockReset();
  mockCreateMutate.mockReset();
  mockMachines.length = 0;
  mockSkills.length = 0;
  mockSkillDetails.clear();
  mockSkillFiles.clear();
});

function makeConnector(overrides: Partial<McpConnectorRecord> = {}): McpConnectorRecord {
  const now = 1_700_000_000_000;
  return {
    id: 'mcp-cua',
    teamId: 'team-1',
    slug: 'cua-driver',
    label: 'cua-driver',
    catalogId: null,
    transport: 'stdio',
    url: null,
    command: 'npx',
    args: ['-y', '@cairn/cua-driver'],
    envKeys: ['API_KEY', 'LOG_LEVEL'],
    origin: 'local',
    sourceHarness: 'claude',
    sourceMachineId: 'm-macbook',
    machineAvailability: {
      'm-mini': { available: false, reason: 'command not found: npx', checkedAt: now },
      'm-macbook': { available: true, reason: null, checkedAt: now },
    },
    headerNames: ['API_KEY', 'LOG_LEVEL'],
    authKind: 'none',
    account: null,
    status: 'error',
    statusReason: null,
    toolCount: null,
    checkedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

if (!('getAttributeNames' in ElementNode.prototype)) {
  Object.defineProperty(ElementNode.prototype, 'getAttributeNames', {
    value(this: ElementNode) {
      return [...this.attributes.keys()];
    },
  });
}

function createTestRoot(host: ElementNode): Root {
  return createHostRoot(host);
}

function mountManageDialog(
  connector: McpConnectorRecord,
  onClose = vi.fn(),
): { container: ElementNode; onClose: ReturnType<typeof vi.fn> } {
  const { host } = installDom();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createTestRoot(host);
  flushSync(() => {
    root?.render(
      h(
        QueryClientProvider,
        { client: qc },
        h(I18nProvider, {
          initialLocale: 'zh',
          children: h(McpConnectorDialog, {
            target: { kind: 'manage', connector },
            live: true,
            teamId: 'team-1',
            onClose,
            onSignIn: () => {},
          }),
        }),
      ),
    );
  });
  return { container: host, onClose };
}

function findByTestId(container: ElementNode, id: string): ElementNode | undefined {
  return descendants(container).find((node) => node.getAttribute('data-testid') === id);
}

function findById(container: ElementNode, id: string): ElementNode | undefined {
  return descendants(container).find((node) => node.getAttribute('id') === id);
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

describe('ManageConnectorDialog stdio management', () => {
  it('never renders blank URL input or 地址 label for stdio connectors, and shows command/args/envKeys plus only the runners it failed on', () => {
    mockMachines.push(
      { id: 'm-mini', displayName: 'Ians-Mac-mini.local', online: true, kind: 'attached' },
      { id: 'm-macbook', displayName: 'xmonsMac-3574.local', online: true, kind: 'local' },
      { id: 'm-studio', displayName: 'Mac-Studio.local', online: false, kind: 'attached' },
    );

    const { container } = mountManageDialog(makeConnector());

    expect(findById(container, 'mcp-manage-url')).toBeUndefined();
    const labels = descendants(container)
      .filter((node) => node.tagName === 'LABEL' || node.tagName === 'SPAN')
      .map((node) => node.textContent.trim());
    expect(labels).not.toContain('地址');

    const cmdInput = findByTestId(container, 'mcp-manage-command-input');
    const argsInput = findByTestId(container, 'mcp-manage-args-input');
    expect(cmdInput?.value).toBe('npx');
    expect(argsInput?.value).toBe('-y @cairn/cua-driver');

    const envName0 = findById(container, 'mcp-manage-env-name-0');
    const envVal0 = findByTestId(container, 'mcp-manage-env-value-0');
    expect(envName0?.value).toBe('API_KEY');
    expect(envVal0?.value).toBe('');
    expect(envVal0?.type).toBe('password');

    expect(findByTestId(container, 'mcp-runner-failures')?.textContent).toBe(
      'Ians-Mac-mini.local：找不到命令 npx',
    );
    expect(container.textContent).not.toContain('xmonsMac-3574.local');
    expect(container.textContent).not.toContain('生效范围');
    expect(container.textContent).not.toContain('仅在指定执行机生效');
    expect(findByTestId(container, 'mcp-scope-project')).toBeUndefined();
    expect(findByTestId(container, 'mcp-machine-filter')).toBeUndefined();

    expect(findButtonByText(container, '完成')).toBeDefined();
    expect(findButtonByText(container, '重新连接')).toBeUndefined();
  });

  it('submits only the edited stdio command/args/env to patchMcpConnector', () => {
    mockMachines.push(
      { id: 'm-mini', displayName: 'Ians-Mac-mini.local', online: true, kind: 'attached' },
      { id: 'm-macbook', displayName: 'xmonsMac-3574.local', online: true, kind: 'local' },
    );
    const updatedRecord = makeConnector({
      command: 'uvx',
      args: ['cua-driver', '--stdio'],
      envKeys: ['API_KEY'],
    });
    mockPatchMutate.mockImplementation(
      (_input: unknown, opts: { onSuccess?: (record: McpConnectorRecord) => void }) => {
        opts.onSuccess?.(updatedRecord);
      },
    );
    const onClose = vi.fn();
    const { container } = mountManageDialog(makeConnector(), onClose);

    setInputValue(findByTestId(container, 'mcp-manage-command-input'), 'uvx');
    setInputValue(findByTestId(container, 'mcp-manage-args-input'), 'cua-driver --stdio');
    setInputValue(findByTestId(container, 'mcp-manage-env-value-0'), 'sk-new-secret');

    const saveBtn = findButtonByText(container, '保存');
    expect(saveBtn).toBeDefined();
    clickEl(saveBtn);

    expect(mockPatchMutate).toHaveBeenCalledTimes(1);
    expect(mockPatchMutate.mock.calls[0]?.[0]).toEqual({
      id: 'mcp-cua',
      body: {
        command: 'uvx',
        args: ['cua-driver', '--stdio'],
        env: { API_KEY: 'sk-new-secret' },
        keepEnvKeys: ['LOG_LEVEL'],
      },
    });
    expect(mockCheckMutate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('omits env from patch payload when env inputs are left blank', () => {
    const { container } = mountManageDialog(makeConnector());

    setInputValue(findByTestId(container, 'mcp-manage-command-input'), 'node');
    clickEl(findButtonByText(container, '保存'));

    expect(mockPatchMutate).toHaveBeenCalledTimes(1);
    const sent = mockPatchMutate.mock.calls[0]?.[0] as { id: string; body: Record<string, unknown> };
    expect(sent.body).toEqual({ command: 'node' });
    expect('env' in sent.body).toBe(false);
  });

  it('keeps HTTP URL editing and OAuth reconnect logic working', () => {
    const httpConnector = makeConnector({
      id: 'mcp-http',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      command: null,
      args: null,
      envKeys: [],
      status: 'connected',
      toolCount: 3,
      machineAvailability: undefined,
    });
    const { container } = mountManageDialog(httpConnector);
    const urlInput = findById(container, 'mcp-manage-url');
    expect(urlInput?.value).toBe('https://mcp.example.com/mcp');
    expect(findByTestId(container, 'mcp-manage-command-input')).toBeUndefined();

    setInputValue(urlInput, 'http://127.0.0.1:8080/mcp');
    clickEl(findButtonByText(container, '保存'));
    expect(mockPatchMutate).toHaveBeenCalledWith(
      { id: 'mcp-http', body: { url: 'http://127.0.0.1:8080/mcp' } },
      expect.any(Object),
    );
  });

  it('marks form dirty when deleting a single env row and preserves remaining untouched keys via keepEnvKeys', () => {
    const { container } = mountManageDialog(
      makeConnector({ envKeys: ['API_KEY', 'SECOND_KEY'] }),
    );
    expect(findButtonByText(container, '保存')).toBeUndefined();
    const removeButtons = descendants(container).filter(
      (node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === '删除这个环境变量',
    );
    expect(removeButtons.length).toBe(2);
    clickEl(removeButtons[0]);

    const saveBtn = findButtonByText(container, '保存');
    expect(saveBtn).toBeDefined();
    clickEl(saveBtn);

    expect(mockPatchMutate).toHaveBeenCalledTimes(1);
    expect(mockPatchMutate.mock.calls[0]?.[0]).toEqual({
      id: 'mcp-cua',
      body: {
        keepEnvKeys: ['SECOND_KEY'],
      },
    });
  });

  it('preserves untouched blank env keys via keepEnvKeys when updating another env key', () => {
    const { container } = mountManageDialog(
      makeConnector({ envKeys: ['API_KEY', 'SECOND_KEY'] }),
    );
    setInputValue(findByTestId(container, 'mcp-manage-env-value-1'), 'updated-beta-value');

    const saveBtn = findButtonByText(container, '保存');
    expect(saveBtn).toBeDefined();
    clickEl(saveBtn);

    expect(mockPatchMutate).toHaveBeenCalledTimes(1);
    expect(mockPatchMutate.mock.calls[0]?.[0]).toEqual({
      id: 'mcp-cua',
      body: {
        env: { SECOND_KEY: 'updated-beta-value' },
        keepEnvKeys: ['API_KEY'],
      },
    });
  });

  it('keeps OAuth reconnect flow intact', () => {
    const onSignIn = vi.fn();
    const oauthConnector = makeConnector({
      id: 'mcp-oauth',
      catalogId: 'cloudflare',
      transport: 'http',
      url: 'https://mcp.cloudflare.com/mcp',
      command: null,
      args: null,
      envKeys: [],
      authKind: 'oauth',
      status: 'needs_auth',
      statusReason: 'refresh_rejected',
      machineAvailability: undefined,
    });
    const { host } = installDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createTestRoot(host);
    flushSync(() => {
      root?.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(I18nProvider, {
            initialLocale: 'zh',
            children: h(McpConnectorDialog, {
              target: { kind: 'manage', connector: oauthConnector },
              live: true,
              teamId: 'team-1',
              onClose: () => {},
              onSignIn,
            }),
          }),
        ),
      );
    });

    expect(host.textContent).toContain('https://mcp.cloudflare.com/mcp');
    clickEl(findButtonByText(host, '重新连接'));
    expect(onSignIn).toHaveBeenCalledWith({ kind: 'reconnect', connector: oauthConnector });
  });
});

describe('Skills & Custom MCP source display and multi-file skill detail', () => {
  it('renders shared, claude, codex, and null sourceHarness cleanly in SkillsPage and CustomMcpView', () => {
    mockSkills.push(
      {
        id: 'sk-claude',
        teamId: 'team-1',
        name: 'claude-skill',
        description: 'from claude',
        origin: 'local',
        sourceHarness: 'claude',
      },
      {
        id: 'sk-codex',
        teamId: 'team-1',
        name: 'codex-skill',
        description: 'from codex',
        origin: 'local',
        sourceHarness: 'codex',
      },
      {
        id: 'sk-shared-local',
        teamId: 'team-1',
        name: 'shared-local-skill',
        description: 'from shared dir',
        origin: 'local',
        sourceHarness: 'shared',
      },
      {
        id: 'sk-shared-cairn',
        teamId: 'team-1',
        name: 'shared-cairn-skill',
        description: 'from shared cairn dir',
        origin: 'cairn',
        sourceHarness: 'shared',
      },
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const skillsHtml = renderToStaticMarkup(
      h(
        MemoryRouter,
        null,
        h(
          QueryClientProvider,
          { client: qc },
          h(
            LiveDataContext.Provider,
            {
              value: {
                live: true,
                teamId: 'team-1',
                userName: '我',
                user: { displayName: '我', avatarUrl: null },
                instanceQuery: undefined,
              },
            },
            h(I18nProvider, { initialLocale: 'zh', children: h(SkillsPage) }),
          ),
        ),
      ),
    );

    expect(skillsHtml).toContain('本机发现 · claude');
    expect(skillsHtml).toContain('本机发现 · codex');
    expect(skillsHtml).toContain('本机发现 · 共享目录');
    expect(skillsHtml).toContain('共享目录');

    const customMcpHtml = renderToStaticMarkup(
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(CustomMcpView, {
          customConnectors: [
            makeConnector({
              id: 'c-shared',
              label: 'Shared MCP',
              origin: 'local',
              sourceHarness: 'shared',
              machineAvailability: undefined,
            }),
          ],
          onBack: () => {},
          onAddServer: () => {},
          onManageConnector: () => {},
        }),
      }),
    );
    expect(customMcpHtml).toContain('本机发现 · 共享目录');
  });

  it('displays all fileNames in multi-file SkillDetailView and switches to scripts content', () => {
    mockSkillDetails.set('multi-skill', {
      id: 'multi-skill',
      name: 'multi-skill',
      description: 'multi file skill',
      fileNames: ['SKILL.md', 'scripts/ping.sh', 'references/guide.md'],
    });
    mockSkillFiles.set('multi-skill::SKILL.md', {
      path: 'SKILL.md',
      content: '---\nname: multi-skill\ndescription: multi file skill\n---\n\nHello skill\n',
    });
    mockSkillFiles.set('multi-skill::scripts/ping.sh', {
      path: 'scripts/ping.sh',
      content: '#!/usr/bin/env bash\necho pong\n',
    });

    const { host } = installDom();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createTestRoot(host);
    flushSync(() => {
      root?.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(
            LiveDataContext.Provider,
            {
              value: {
                live: true,
                teamId: 'team-1',
                userName: '我',
                user: { displayName: '我', avatarUrl: null },
                instanceQuery: undefined,
              },
            },
            h(I18nProvider, {
              initialLocale: 'zh',
              children: h(SkillDetailView, {
                skillId: 'multi-skill',
                skill: { name: 'multi-skill', description: 'multi file skill' },
                onBack: () => {},
                onRenamed: () => {},
                onRequestDelete: () => {},
              }),
            }),
          ),
        ),
      );
    });

    const scriptTab = findButtonByText(host, 'scripts/ping.sh');
    expect(scriptTab).toBeDefined();
    expect(findButtonByText(host, 'references/guide.md')).toBeDefined();

    clickEl(scriptTab);
    const doc = findByTestId(host, 'skill-detail-doc');
    expect(doc?.textContent).toContain('echo pong');
  });
});
