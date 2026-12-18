import {
  createDesktopShellDescriptor,
  DESKTOP_BRIDGE_VERSION,
  DESKTOP_SHELL_USER_AGENT,
  MIN_SUPPORTED_BRIDGE_VERSION,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopUpdateSkewView } from '../src/board/desktop-update.js';
import { runnerStep } from '../src/board/setup-prompt.js';
import {
  desktopCapabilityState,
  desktopShellDescriptor,
  isDesktopShell,
  localProviderBridge,
  localRunnerBridge,
  localRunnerCapabilityState,
  ownComputerBridge,
  ownComputerCapabilityState,
} from '../src/desktop-shell.js';
import { EN } from '../src/i18n/en.js';
import { translate, type TFunc } from '../src/i18n/translate.js';

const zh: TFunc = (key, vars) => translate('zh', EN, key, vars);
const en: TFunc = (key, vars) => translate('en', EN, key, vars);

describe('desktop shell descriptor & capability negotiation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds frozen-ready descriptor flags for local and remote modes', () => {
    expect(
      createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: true, isMac: true }),
    ).toEqual({
      shellVersion: '0.1.730',
      bridgeVersion: DESKTOP_BRIDGE_VERSION,
      capabilities: {
        updateInstall: true,
        remoteServerUpdate: false,
        antigravitySignIn: true,
        hostSwitch: true,
        localProviders: true,
        devinSignIn: true,
        localRunner: true,
        ownComputer: true,
      },
    });
    expect(
      createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: false, isMac: true })
        .capabilities,
    ).toMatchObject({
      antigravitySignIn: true,
      localRunner: true,
      localProviders: true,
      devinSignIn: false,
      ownComputer: true,
    });
    expect(
      createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: false, isMac: false })
        .capabilities.ownComputer,
    ).toBe(false);
  });

  it('hides desktop-only capabilities and Update Cairn in plain browsers (E9)', () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/156.0 Safari/537.36' });
    expect(isDesktopShell()).toBe(false);
    expect(localRunnerCapabilityState()).toBe('hidden');
    expect(ownComputerCapabilityState()).toBe('hidden');
    expect(localRunnerBridge()).toBeNull();
    expect(localProviderBridge()).toBeNull();
  });

  it('treats desktop UA or cairnDesktop object without methods as needs-update (E1/E2)', () => {
    vi.stubGlobal('window', { cairnDesktop: {} });
    expect(isDesktopShell()).toBe(true);
    expect(localRunnerCapabilityState()).toBe('needs-update');
    expect(ownComputerCapabilityState()).toBe('needs-update');
    expect(localProviderBridge()).toBeNull();
    expect(localRunnerBridge()).toBeNull();
    expect(ownComputerBridge()).toBeUndefined();

    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', {
      userAgent: `Mozilla/5.0 ${DESKTOP_SHELL_USER_AGENT}`,
    });
    expect(isDesktopShell()).toBe(true);
    expect(localRunnerCapabilityState()).toBe('needs-update');
  });

  it('requires reconnect on localRunnerBridge when transitional shell lacks descriptor (E1/E7)', () => {
    const reconnect = vi.fn();
    vi.stubGlobal('window', { cairnDesktop: { localRunner: {} } });
    expect(localRunnerCapabilityState()).toBe('needs-update');
    expect(localRunnerBridge()).toBeNull();

    vi.stubGlobal('window', { cairnDesktop: { localRunner: { reconnect } } });
    expect(localRunnerCapabilityState()).toBe('allowed');
    expect(localRunnerBridge()?.reconnect).toBe(reconnect);
  });

  it('prompts Update Cairn when shell descriptor bridgeVersion is below floor (E11)', () => {
    const descriptor = {
      ...createDesktopShellDescriptor({ shellVersion: '0.1.720', localMode: true, isMac: true }),
      bridgeVersion: MIN_SUPPORTED_BRIDGE_VERSION - 1,
    };
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: descriptor,
        localRunner: { reconnect: vi.fn() },
      },
    });
    expect(localRunnerCapabilityState()).toBe('needs-update');
    expect(localRunnerBridge()).toBeNull();
  });

  it('keeps own-computer permissions available in remote mode on a Mac and hides them off a Mac, without false Update Cairn', () => {
    const ownComputer = { permissions: vi.fn(), guide: vi.fn() };
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: false, isMac: true }),
        ownComputer,
      },
    });
    expect(ownComputerCapabilityState()).toBe('allowed');
    expect(desktopCapabilityState('hostSwitch', true)).toBe('allowed');

    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: false, isMac: false }),
        ownComputer,
      },
    });
    expect(ownComputerCapabilityState()).toBe('hidden');
    expect(ownComputerBridge()).toBeUndefined();
  });

  it('offers local provider import when the desktop is connected to a remote server', () => {
    const localProviders = { scan: vi.fn(), import: vi.fn() };
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: createDesktopShellDescriptor({ shellVersion: '0.1.910', localMode: false, isMac: true }),
        localProviders,
      },
    });
    expect(localProviderBridge()).toBe(localProviders);
  });

  it('returns each bridge when shell descriptor allows it', () => {
    const localProviders = { scan: vi.fn(), import: vi.fn() };
    const localRunner = { reconnect: vi.fn() };
    const ownComputer = { guide: vi.fn(), permissions: vi.fn() };
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: createDesktopShellDescriptor({ shellVersion: '0.1.730', localMode: true, isMac: true }),
        localProviders,
        localRunner,
        ownComputer,
      },
    });
    expect(localProviderBridge()).toBe(localProviders);
    expect(localRunnerBridge()).toBe(localRunner);
    expect(ownComputerBridge()).toBe(ownComputer);
  });
});

describe('runnerStep without browser fallback', () => {
  it('treats an offline local machine as reconnectable without falling back to cairn start', () => {
    const step = runnerStep(
      [{ displayName: 'studioMac', online: false, kind: 'local' }],
      'cairn start',
      zh,
    );
    expect(step.reconnect).toBe(true);
    expect(step.title).toBe('studioMac 离线');
    expect(step.why).toBe('Cairn 会在这台电脑唤醒后自动重连。');
    expect(step.command).toBeNull();
  });

  it('keeps the CLI restart hint when a remote machine is offline', () => {
    const step = runnerStep(
      [{ displayName: 'build-box', online: false, kind: 'remote' }],
      'cairn start',
      en,
    );
    expect(step.reconnect).toBe(false);
    expect(step.title).toBe('build-box is offline');
    expect(step.command).toBe('cairn start');
  });
});

describe('desktopUpdateSkewView and i18n cleanup', () => {
  it('shows Update Cairn by default and tracks active desktop update states', () => {
    expect(desktopUpdateSkewView({ status: 'idle' }, zh)).toEqual({
      label: '更新 Cairn',
      busy: false,
      error: null,
    });
    expect(desktopUpdateSkewView({ status: 'idle' }, en)).toEqual({
      label: 'Update Cairn',
      busy: false,
      error: null,
    });
    expect(desktopUpdateSkewView({ status: 'downloading', version: '0.2.0', percent: 42 }, en)).toEqual({
      label: 'Updating 42%',
      busy: true,
      error: null,
    });
    expect(desktopUpdateSkewView({ status: 'error', message: 'network timeout' }, en)).toEqual({
      label: 'Update failed; click to retry',
      busy: false,
      error: 'network timeout',
    });
    expect(en('请下载安装最新版 Cairn。')).toBe('Download and install the latest Cairn.');
  });

  it('removes obsolete browser-fallback strings from i18n', () => {
    expect('在 Cairn 桌面 App 中打开这一页，即可重新登录 Antigravity。' in EN).toBe(false);
    expect('这台电脑无法安装 Antigravity。请在 Mac 上的 Cairn 桌面 App 中重新登录。' in EN).toBe(
      false,
    );
    expect('请在这台 Mac 的 Cairn 桌面应用里完成权限授权与检查。' in EN).toBe(false);
  });

  it('coexists with fullscreen hooks on cairnDesktop.shell', () => {
    const localRunner = { reconnect: vi.fn() };
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: { isFullScreen: vi.fn(), onFullScreenChange: vi.fn() },
        localRunner,
      },
    });
    expect(desktopShellDescriptor()).toBeNull();
    expect(localRunnerCapabilityState()).toBe('allowed');

    const descriptor = createDesktopShellDescriptor({
      shellVersion: '0.1.735',
      localMode: false,
      isMac: true,
    });
    vi.stubGlobal('window', {
      cairnDesktop: {
        shell: {
          ...descriptor,
          isFullScreen: vi.fn(),
          onFullScreenChange: vi.fn(),
        },
        localRunner,
      },
    });
    expect(desktopShellDescriptor()).toEqual(descriptor);
    expect(localRunnerCapabilityState()).toBe('allowed');
  });
});
