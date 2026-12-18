import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/embedded-shell.js';
import { writeCachedHostStatus } from '../src/resources/desktop-host-cache.js';
import { DesktopHostPanel } from '../src/resources/desktop-host-panel.js';
import { installDom } from './mini-dom.js';

const harness = vi.hoisted(() => ({
  bridge: null as DesktopHostBridge | null,
  hostDialogOpen: false,
  onChangeClick: undefined as (() => void) | undefined,
}));

vi.mock('../src/desktop-shell.js', () => ({
  desktopHost: () => harness.bridge,
  desktopMacosUnlock: () => null,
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
  ToggleSwitch: () => null,
}));
vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, onClick, disabled, ...rest }: Record<string, unknown>) => {
    if (rest['data-testid'] === 'desktop-host-change') {
      harness.onChangeClick = onClick as (() => void) | undefined;
    }
    return h(
      'button',
      { type: 'button', disabled, onClick, 'data-testid': rest['data-testid'] },
      children as ReactNode,
    );
  },
}));
vi.mock('../src/resources/host-change-dialog.js', () => ({
  HostChangeDialog: ({ open }: { open: boolean }) => {
    harness.hostDialogOpen = open;
    return open ? h('div', { 'data-testid': 'host-change-dialog-open' }, 'HOST_DIALOG_OPEN') : null;
  },
  hostOriginOf: (url: string | null) => url,
}));

describe('keep-alive settings portal dialog active guards (#5654)', () => {
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      flushSync(() => root?.unmount());
      root = undefined;
    }
    harness.bridge = null;
    harness.hostDialogOpen = false;
    harness.onChangeClick = undefined;
    vi.restoreAllMocks();
  });

  it('hides HostChangeDialog in DesktopHostPanel when EmbeddedShell becomes inactive', () => {
    const status: DesktopHostStatus = {
      activeId: 'local',
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
      connections: [{ id: 'local', kind: 'local', name: 'Local', url: 'http://127.0.0.1:4100' }],
    };
    const bridge: DesktopHostBridge = {
      status: vi.fn().mockResolvedValue(status),
      addRemote: vi.fn(),
      removeRemote: vi.fn(),
      setResident: vi.fn(),
      pairRemote: vi.fn(),
    };
    harness.bridge = bridge;
    writeCachedHostStatus(bridge, status);

    const { host } = installDom();
    root = createRoot(host as unknown as Element);

    const renderWithActive = (active: boolean) => {
      flushSync(() => {
        root?.render(
          h(I18nProvider, {
            initialLocale: 'zh',
            children: h(
              EmbeddedShell,
              { value: { titleMetaSlot: null, active } },
              h(DesktopHostPanel),
            ),
          }),
        );
      });
    };

    renderWithActive(true);
    expect(harness.onChangeClick).toBeDefined();
    flushSync(() => {
      harness.onChangeClick?.();
    });
    expect(harness.hostDialogOpen).toBe(true);
    expect(host.textContent).toContain('HOST_DIALOG_OPEN');

    renderWithActive(false);
    expect(harness.hostDialogOpen).toBe(false);
    expect(host.textContent).not.toContain('HOST_DIALOG_OPEN');
  });

  it('gates all portal dialogs in ImConnectionsPage, RemoteAccessPage, ProvidersSection, and DesktopHostPanel on useEmbeddedShellActive', () => {
    const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

    const imSrc = read('src/routes/im-page.tsx');
    expect(imSrc).toMatch(/\{active\s*&&\s*connectingSlack\s*&&\s*\(\s*<SlackConnectDialog/);
    expect(imSrc).toMatch(/\{active\s*&&\s*wechatLogin\s*!==\s*null\s*&&\s*\(\s*<WechatLoginDialog/);
    expect(imSrc).toMatch(/<DeleteConfirm[\s\S]*?open=\{active\s*&&\s*deleting\s*!==\s*null\}/);

    const remoteSrc = read('src/routes/remote-access-page.tsx');
    expect(remoteSrc).toMatch(
      /\{active\s*&&\s*pairing\s*!==\s*null\s*&&\s*routesQ\.data\s*!==\s*undefined\s*&&\s*candidates\.length\s*>\s*0\s*&&\s*\(\s*<PairingDialog/,
    );
    expect(remoteSrc).toMatch(/\{active\s*&&\s*settingPassword\s*&&\s*\(\s*<SignInPasswordDialog/);
    expect(remoteSrc).toMatch(
      /<DeleteConfirm[\s\S]*?open=\{active\s*&&\s*revokingDevice\s*!==\s*null\}/,
    );

    const providersSrc = read('src/resources/providers-page.tsx');
    expect(providersSrc).toMatch(/\{active\s*&&\s*<AccountDialogsHost\s*\/>\}/);
    expect(providersSrc).toMatch(
      /<AddProviderFlow[\s\S]*?view=\{active\s*\?\s*addView\s*:\s*'closed'\}/,
    );

    const desktopSrc = read('src/resources/desktop-host-panel.tsx');
    expect(desktopSrc).toMatch(/const active = useEmbeddedShellActive\(\)/);
    expect(desktopSrc).toMatch(/<HostChangeDialog[\s\S]*?open=\{active\s*&&\s*changing\}/);
  });
});
