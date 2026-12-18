import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopMacosUnlockBridge } from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { DesktopHostPanel } from '../src/resources/desktop-host-panel.js';
import { LocalKeychainPanel } from '../src/resources/local-keychain-panel.js';
import { installDom } from './mini-dom.js';

const harness = vi.hoisted(() => ({
  bridge: null as DesktopHostBridge | null,
  unlockBridge: null as DesktopMacosUnlockBridge | null,
}));

vi.mock('../src/desktop-shell.js', () => ({
  desktopHost: () => harness.bridge,
  desktopMacosUnlock: () => harness.unlockBridge,
  useDesktopLocaleSync: () => {},
}));
vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock('../src/components/settings-list.js', () => ({
  SETTINGS_SECTION_TITLE_CLS: '',
  SettingsPanel: ({ header, children }: { header: ReactNode; children: ReactNode }) =>
    h('section', null, header, children),
}));
vi.mock('../src/components/toggle-switch.js', () => ({
  ToggleSwitch: ({
    checked,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
    'data-testid'?: string;
  }) =>
    h('button', {
      type: 'button',
      'aria-checked': String(Boolean(checked)),
      'data-testid': rest['data-testid'],
      onClick: () => onCheckedChange?.(!checked),
    }),
}));
vi.mock('../src/components/info-tip.js', () => ({
  InfoTip: () => null,
}));
vi.mock('../src/components/ui/badge.js', () => ({
  Badge: ({ children, ...rest }: { children: ReactNode; 'data-testid'?: string }) =>
    h('span', { 'data-testid': rest['data-testid'] }, children),
}));
vi.mock('../src/components/ui/input.js', () => ({
  Input: (props: Record<string, unknown>) => h('input', props),
}));
vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, onClick, disabled, ...rest }: Record<string, unknown>) =>
    h(
      'button',
      { type: 'button', disabled, onClick, 'data-testid': rest['data-testid'] },
      children as ReactNode,
    ),
}));
vi.mock('../src/resources/host-change-dialog.js', () => ({
  HostChangeDialog: () => null,
  hostOriginOf: (url: string | null) => {
    if (!url) return null;
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  },
}));

describe('DesktopHostPanel', () => {
  let root: Root | undefined;

  afterEach(async () => {
    if (root !== undefined) {
      flushSync(() => root?.unmount());
      root = undefined;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    harness.bridge = null;
    harness.unlockBridge = null;
    vi.restoreAllMocks();
  });

  function mountNode(node: ReactNode) {
    const { host } = installDom();
    root = createRoot(host as unknown as Element);
    flushSync(() => {
      root?.render(h(I18nProvider, { initialLocale: 'zh', children: node }));
    });
    return host;
  }

  function mountPanel(bridge: DesktopHostBridge) {
    harness.bridge = bridge;
    return mountNode(h(DesktopHostPanel));
  }

  it('catches a status IPC failure on mount instead of leaving an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mountPanel({
        status: vi.fn().mockRejectedValue(new Error('ipc offline')),
        addRemote: vi.fn(),
        removeRemote: vi.fn(),
        setResident: vi.fn(),
        pairRemote: vi.fn(),
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('shows pure origin for remote hosts, omits legacy aliases, host version row, and keychain unlock', async () => {
    const host = mountPanel({
      status: vi.fn().mockResolvedValue({
        activeId: 'remote-tw',
        connections: [
          { id: 'local', kind: 'local', name: 'This computer', url: null },
          { id: 'remote-tw', kind: 'remote', name: 'Cairn 台湾直连', url: 'https://tw.example.com/app#pair=x' },
        ],
        residentSupported: true,
        residentInstalled: false,
        attachedToResident: false,
      }),
      addRemote: vi.fn(),
      removeRemote: vi.fn(),
      setResident: vi.fn(),
      pairRemote: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain('主机连接');
    });
    expect(host.textContent).toContain('https://tw.example.com');
    expect(host.textContent).not.toContain('Cairn 台湾直连');
    expect(host.textContent).not.toContain('当前主机版本');
    expect(host.textContent).not.toContain('锁屏自动解锁');
  });

  it('renders LocalKeychainPanel only when macOS unlock is supported and shows scope badge', async () => {
    harness.unlockBridge = {
      status: vi.fn().mockResolvedValue({
        supported: true,
        enabled: false,
        username: null,
        defaultUsername: 'ian',
      }),
      save: vi.fn(),
      clear: vi.fn(),
    };
    const supportedHost = mountNode(h(LocalKeychainPanel));
    await vi.waitFor(() => {
      expect(supportedHost.textContent).toContain('本机钥匙串');
    });
    expect(supportedHost.textContent).toContain('仅存当前 Mac · 不上传服务端');
    expect(supportedHost.textContent).toContain('锁屏自动解锁');
    expect(supportedHost.textContent).not.toContain('记住本机解锁密码');

    flushSync(() => root?.unmount());
    root = undefined;
    harness.unlockBridge = {
      status: vi.fn().mockResolvedValue({
        supported: false,
        enabled: false,
        username: null,
        defaultUsername: null,
      }),
      save: vi.fn(),
      clear: vi.fn(),
    };
    const unsupportedHost = mountNode(h(LocalKeychainPanel));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(unsupportedHost.textContent).toBe('');
  });
});
