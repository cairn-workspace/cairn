import {
  DESKTOP_SHELL_USER_AGENT,
  type DesktopActivity,
  type DesktopLocalProvider,
  type DesktopNotifyPayload,
  type DesktopPresenceState,
  type DesktopProviderImportInput,
  type DesktopProviderImportResult,
  type DesktopRollbackNotice,
  type DesktopShellCapabilities,
  type DesktopShellDescriptor,
  type DesktopTrayState,
  type DesktopUpdateInstallResult,
  type DesktopUpdateState,
  type HostPermissions,
  MIN_SUPPORTED_BRIDGE_VERSION,
  type NativeTrayMenu,
  type RemoteVersionState,
  WINDOWS_DESKTOP_SHELL_USER_AGENT,
} from '@cairn/shared';
import { useEffect } from 'react';
import { desktopWindowFrame } from './desktop-env.js';
import { currentEnDict } from './i18n/dict.js';
import { readStoredLocale } from './i18n/locale.js';
import { type TVars, translate } from './i18n/translate.js';
import { safeLocalStorage } from './safe-storage.js';

export const MAC_DESKTOP_SHELL = 'mac-desktop';
export const WINDOWS_DESKTOP_SHELL = 'windows-desktop';

function desktopShellOf(userAgent: string): string | null {
  if (userAgent.includes(WINDOWS_DESKTOP_SHELL_USER_AGENT)) return WINDOWS_DESKTOP_SHELL;
  if (userAgent.includes(DESKTOP_SHELL_USER_AGENT)) return MAC_DESKTOP_SHELL;
  return null;
}

export function markDesktopShell(root: HTMLElement, userAgent: string): boolean {
  const shell = desktopShellOf(userAgent);
  if (shell === null) return false;
  root.dataset.shell = shell;
  const strip = root.ownerDocument.createElement('div');
  strip.className = 'desktop-drag-strip';
  strip.setAttribute('aria-hidden', 'true');
  root.ownerDocument.body.append(strip);
  if ('addEventListener' in root.ownerDocument) installWindowDrag(root.ownerDocument);
  return true;
}

const DESKTOP_DRAG_STRIP_HEIGHT = 8;
const DESKTOP_OVERLAY_DRAG_HEIGHT = 44;

const DRAG_INTERACTIVE_TAGS = new Set([
  'A',
  'BUTTON',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'LABEL',
  'SUMMARY',
]);

const DRAG_INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'option',
  'combobox',
  'slider',
  'spinbutton',
  'textbox',
  'searchbox',
]);

export interface DragProbeElement {
  parentElement: DragProbeElement | null;
  getBoundingClientRect: () => { top: number };
  tagName?: string;
  getAttribute?: (name: string) => string | null;
}

type DragStyleReader = (
  element: DragProbeElement,
  pseudo?: '::before',
) => {
  region: string;
  height: string;
};

function isInteractiveDragElement(element: DragProbeElement): boolean {
  const tag = element.tagName?.toUpperCase();
  if (tag !== undefined && DRAG_INTERACTIVE_TAGS.has(tag)) return true;
  if (typeof element.getAttribute !== 'function') return false;
  const contentEditable = element.getAttribute('contenteditable');
  if (contentEditable !== null && contentEditable !== 'false') return true;
  const tabIndex = element.getAttribute('tabindex');
  if (tabIndex !== null && tabIndex !== '-1') return true;
  const role = element.getAttribute('role');
  if (role !== null && DRAG_INTERACTIVE_ROLES.has(role)) return true;
  return false;
}

export function isWindowDragPoint(
  target: DragProbeElement | null,
  clientY: number,
  readStyle: DragStyleReader,
  topStripHeight = 0,
): boolean {
  for (let probe = target; probe; probe = probe.parentElement) {
    const attr =
      typeof probe.getAttribute === 'function'
        ? probe.getAttribute('data-tauri-drag-region')
        : null;
    if (attr === 'false') return false;
    if (isInteractiveDragElement(probe) && attr === null) return false;
    if (attr === 'deep') break;
  }
  for (let element = target; element; element = element.parentElement) {
    const attr =
      typeof element.getAttribute === 'function'
        ? element.getAttribute('data-tauri-drag-region')
        : null;
    if (attr === 'false') return false;
    const own = readStyle(element).region;
    if (own === 'no-drag') return false;
    if (attr === 'deep') return true;
    if ((attr === '' || attr === 'true') && element === target) return true;
    const before = readStyle(element, '::before');
    if (before.region === 'drag') {
      const height = Number.parseFloat(before.height);
      if (Number.isFinite(height) && clientY < element.getBoundingClientRect().top + height) {
        return true;
      }
    }
    if (own === 'drag') return true;
  }
  if (
    topStripHeight > 0 &&
    clientY >= 0 &&
    clientY < DESKTOP_OVERLAY_DRAG_HEIGHT &&
    target !== null &&
    typeof target.getAttribute === 'function' &&
    target.getAttribute('data-slot') === 'dialog-overlay'
  ) {
    return true;
  }
  return topStripHeight > 0 && clientY >= 0 && clientY < topStripHeight;
}

interface TauriWindowApi {
  getCurrentWindow?: () => { startDragging?: () => Promise<void> };
}

export function installWindowDrag(doc: Document): void {
  const readStyle: DragStyleReader = (element, pseudo) => {
    const style =
      element instanceof Element ? doc.defaultView?.getComputedStyle(element, pseudo) : undefined;
    return {
      region: style?.getPropertyValue('--app-region').trim() ?? '',
      height: style?.height ?? '',
    };
  };
  doc.addEventListener(
    'mousedown',
    (event) => {
      const windows = doc.documentElement?.dataset?.shell === WINDOWS_DESKTOP_SHELL;
      if (event.button !== 0 || event.defaultPrevented) return;
      if (event.detail > (windows ? 2 : 1)) return;
      if (doc.documentElement?.hasAttribute('data-fullscreen')) return;
      const target =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const stripHeight =
        doc.documentElement?.dataset?.shell !== undefined ? DESKTOP_DRAG_STRIP_HEIGHT : 0;
      if (!isWindowDragPoint(target, event.clientY, readStyle, stripHeight)) return;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      const win = doc.defaultView ?? window;
      if (event.detail === 2) {
        void desktopWindowFrame(win)?.control('toggle-maximize');
        return;
      }
      const windowDrag = (win as Window & { cairnDesktop?: { windowDrag?: () => unknown } })
        .cairnDesktop?.windowDrag;
      if (typeof windowDrag === 'function') {
        void Promise.resolve(windowDrag()).catch((error) => {
          console.debug('cairn: window drag bridge failed', error);
        });
        return;
      }
      const tauriWindow = (win as Window & { __TAURI__?: { window?: TauriWindowApi } }).__TAURI__
        ?.window;
      void tauriWindow?.getCurrentWindow?.().startDragging?.();
    },
    true,
  );
}

interface DesktopWindowControlsBridge {
  setVisible: (visible: boolean) => void;
}

export interface DesktopShellBridge {
  isFullScreen?: () => Promise<boolean>;
  onFullScreenChange?: (listener: (fullScreen: boolean) => void) => () => void;
  preferences?: () => Promise<{ locale: 'zh' | 'en'; theme: 'system' | 'light' | 'dark' }>;
  setLocale?: (locale: 'zh' | 'en') => void;
  setTheme?: (theme: 'system' | 'light' | 'dark') => void;
}

export function useDesktopLocaleSync(locale: 'zh' | 'en'): void {
  useEffect(() => {
    (
      window as Window & { cairnDesktop?: { shell?: DesktopShellBridge } }
    ).cairnDesktop?.shell?.setLocale?.(locale);
  }, [locale]);
}

export function syncDesktopFullScreen(root: HTMLElement): () => void {
  const apply = (fullScreen: boolean): void => {
    if (fullScreen) root.dataset.fullscreen = '';
    else delete root.dataset.fullscreen;
  };
  const shell = (window as Window & { cairnDesktop?: { shell?: DesktopShellBridge } }).cairnDesktop
    ?.shell;
  if (shell === undefined) {
    delete root.dataset.fullscreen;
    return () => {};
  }
  let active = true;
  void shell.isFullScreen?.().then((fullScreen) => {
    if (active) apply(fullScreen === true);
  });
  const unsubscribe = shell.onFullScreenChange?.((fullScreen) => apply(fullScreen === true));
  return () => {
    active = false;
    unsubscribe?.();
  };
}

export function setDesktopWindowControlsVisible(visible: boolean): void {
  (
    window as Window & { cairnDesktop?: { windowControls?: DesktopWindowControlsBridge } }
  ).cairnDesktop?.windowControls?.setVisible(visible);
}

export interface DesktopNotifyBridge {
  show: (payload: DesktopNotifyPayload) => void;
  dismiss?: (tag: string) => void;
  onFailed?: (listener: (deliveryId: string) => void) => () => void;
}

export function desktopNotify(): DesktopNotifyBridge | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as Window & { cairnDesktop?: { notify?: DesktopNotifyBridge } }).cairnDesktop?.notify ??
    null
  );
}

export interface DesktopPresenceBridge {
  state: () => Promise<(DesktopPresenceState & { clientId?: string }) | null>;
  nextSeq?: () => number;
  subscribe: (
    listener: (state: DesktopPresenceState & { clientId?: string }) => void,
  ) => () => void;
}

export function desktopPresence(): DesktopPresenceBridge | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as Window & { cairnDesktop?: { presence?: DesktopPresenceBridge } }).cairnDesktop
      ?.presence ?? null
  );
}

interface DesktopActivityBridge {
  report: (activity: DesktopActivity) => void;
}

export function desktopActivity(): DesktopActivityBridge | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as Window & { cairnDesktop?: { activity?: DesktopActivityBridge } }).cairnDesktop
      ?.activity ?? null
  );
}

interface DesktopNavigateBridge {
  subscribe: (listener: (path: string) => void) => () => void;
}

export function followDesktopNavigation(navigate: (path: string) => void): void {
  (
    window as Window & { cairnDesktop?: { navigate?: DesktopNavigateBridge } }
  ).cairnDesktop?.navigate?.subscribe((path) => {
    if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
      window.dispatchEvent(new Event('cairn:user-activity'));
    }
    navigate(path);
  });
}

export interface DesktopTrayBridge {
  state: () => Promise<DesktopTrayState | null>;
  subscribe: (listener: (state: DesktopTrayState) => void) => () => void;
  publish: (menu: NativeTrayMenu, locale?: 'zh' | 'en') => void;
  onOpened: (listener: () => void) => () => void;
}

export function desktopTray(): DesktopTrayBridge | null {
  return (
    (window as Window & { cairnDesktop?: { tray?: DesktopTrayBridge } }).cairnDesktop?.tray ?? null
  );
}

export interface DesktopHostConnection {
  id: string;
  kind: 'local' | 'remote';
  name: string;
  url: string | null;
}

export interface DesktopHostStatus {
  activeId: string;
  connections: DesktopHostConnection[];
  residentSupported: boolean;
  residentInstalled: boolean;
  attachedToResident: boolean;
}

export interface DiscoveredLanHost {
  instanceId: string;
  hostName: string;
  address: string;
  port: number;
  url: string;
  version: string | null;
  source: 'lan';
}

export interface DesktopHostBridge {
  status: () => Promise<DesktopHostStatus | null>;
  addRemote: (input: { name?: string; url: string }) => Promise<DesktopHostStatus | null>;
  removeRemote: (id: string) => Promise<DesktopHostStatus | null>;
  // Redeems a pairing link's one-time code with the new host and saves the device token it issues; resolves to the token.
  pairRemote: (input: {
    origin: string;
    code: string;
    environmentId?: string | undefined;
    name: string;
  }) => Promise<string>;
  setResident: (enabled: boolean) => Promise<DesktopHostStatus | null>;
  discoverLanHosts?: (timeoutMs?: number) => Promise<DiscoveredLanHost[]>;
}

// What the Mac shell reports while it opens or changes the host (apps/tauri/src-tauri/src/host_switch.rs): its steps
// in the app language, the one under way, and when the change and that step began.
export interface DesktopHostTransition {
  switching: boolean;
  title: string;
  hostName: string;
  hostOrigin: string | null;
  steps: { key: string; label: string; waiting: string }[];
  current: number;
  startedAtMs: number;
  stepStartedAtMs: number;
}

// The shell's host bridge also restarts the app on another host. Only switchDesktopHost reads that, and only
// HostChangeDialog's 更换 calls it (biome plugin scripts/biome-plugins/no-host-switch.grit). `pressedAtMs`: when 更换
// was pressed, so the shell counts the seconds from there. A shell without `onTransition` reports no steps.
interface DesktopHostShell extends DesktopHostBridge {
  switch: (id: string, pressedAtMs?: number) => Promise<DesktopHostStatus | null>;
  onTransition?: (listener: (transition: DesktopHostTransition | null) => void) => () => void;
}

function desktopHostShell(): DesktopHostShell | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as Window & { cairnDesktop?: { host?: DesktopHostShell } }).cairnDesktop?.host ?? null
  );
}

export function desktopHost(): DesktopHostBridge | null {
  return desktopHostShell();
}

export function switchDesktopHost(
  id: string,
  pressedAtMs: number,
): Promise<DesktopHostStatus | null> {
  const shell = desktopHostShell();
  if (shell === null) return Promise.reject(new Error('desktop host bridge unavailable'));
  return shell.switch(id, pressedAtMs);
}

export function onDesktopHostTransition(
  listener: (transition: DesktopHostTransition | null) => void,
): () => void {
  return desktopHostShell()?.onTransition?.(listener) ?? (() => {});
}

export type DesktopCapabilityState = 'allowed' | 'needs-update' | 'hidden';

interface CairnDesktopWindow extends Window {
  cairnDesktop?: {
    shell?: DesktopShellBridge & Partial<DesktopShellDescriptor>;
    notify?: DesktopNotifyBridge;
    presence?: DesktopPresenceBridge;
    update?: DesktopUpdateBridge;
    localProviders?: LocalProviderBridge;
    localRunner?: LocalRunnerBridge;
    ownComputer?: OwnComputerBridge;
    macosUnlock?: DesktopMacosUnlockBridge;
  };
}

export interface DesktopMacosUnlockStatus {
  supported: boolean;
  enabled: boolean;
  username: string | null;
  defaultUsername: string | null;
}

export interface DesktopMacosUnlockBridge {
  status: () => Promise<DesktopMacosUnlockStatus | null>;
  save: (input: { username?: string; password: string }) => Promise<DesktopMacosUnlockStatus>;
  clear: () => Promise<DesktopMacosUnlockStatus>;
}

export function desktopMacosUnlock(): DesktopMacosUnlockBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as CairnDesktopWindow).cairnDesktop?.macosUnlock ?? null;
}

export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  if ((window as CairnDesktopWindow).cairnDesktop !== undefined) return true;
  return typeof navigator !== 'undefined' && navigator.userAgent.includes(DESKTOP_SHELL_USER_AGENT);
}

export function desktopShellDescriptor(): DesktopShellDescriptor | null {
  if (typeof window === 'undefined') return null;
  const raw = (window as CairnDesktopWindow).cairnDesktop?.shell;
  if (
    raw == null ||
    typeof raw !== 'object' ||
    typeof raw.shellVersion !== 'string' ||
    typeof raw.bridgeVersion !== 'number' ||
    typeof raw.capabilities !== 'object' ||
    raw.capabilities === null
  ) {
    return null;
  }
  return {
    shellVersion: raw.shellVersion,
    bridgeVersion: raw.bridgeVersion,
    capabilities: raw.capabilities,
  };
}

export function desktopCapabilityState(
  capability: keyof DesktopShellCapabilities,
  methodPresent: boolean,
  opts?: { localOnly?: boolean; minBridgeVersion?: number },
): DesktopCapabilityState {
  if (!isDesktopShell()) return 'hidden';
  const minBridgeVersion = opts?.minBridgeVersion ?? MIN_SUPPORTED_BRIDGE_VERSION;
  const descriptor = desktopShellDescriptor();
  if (descriptor !== null) {
    if (descriptor.bridgeVersion < minBridgeVersion) return 'needs-update';
    if (
      opts?.localOnly === true &&
      descriptor.capabilities[capability] === false &&
      methodPresent
    ) {
      return 'hidden';
    }
    return descriptor.capabilities[capability] === true && methodPresent
      ? 'allowed'
      : 'needs-update';
  }
  return methodPresent ? 'allowed' : 'needs-update';
}

export interface DesktopUpdateBridge {
  state: () => Promise<DesktopUpdateState | null>;
  check: () => Promise<void>;
  install: () => Promise<DesktopUpdateInstallResult | undefined>;
  rollbackNotice: () => Promise<DesktopRollbackNotice | null>;
  subscribe: (listener: (state: DesktopUpdateState) => void) => () => void;
  remoteState: () => Promise<RemoteVersionState | null>;
  retryRemote: () => Promise<void>;
  subscribeRemote: (listener: (state: RemoteVersionState) => void) => () => void;
}

export function desktopUpdates(): DesktopUpdateBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as CairnDesktopWindow).cairnDesktop?.update ?? null;
}

export interface LocalProviderBridge {
  scan: () => Promise<DesktopLocalProvider[]>;
  import: (input: DesktopProviderImportInput) => Promise<DesktopProviderImportResult[]>;
}

export function localProviderBridge(): LocalProviderBridge | null {
  const bridge =
    typeof window === 'undefined'
      ? undefined
      : (window as CairnDesktopWindow).cairnDesktop?.localProviders;
  const state = desktopCapabilityState('localProviders', typeof bridge?.scan === 'function', {
    localOnly: true,
  });
  return state === 'allowed' ? (bridge ?? null) : null;
}

export interface LocalRunnerBridge {
  reconnect: () => Promise<void>;
}

export function localRunnerCapabilityState(minBridgeVersion?: number): DesktopCapabilityState {
  const bridge =
    typeof window === 'undefined'
      ? undefined
      : (window as CairnDesktopWindow).cairnDesktop?.localRunner;
  return desktopCapabilityState('localRunner', typeof bridge?.reconnect === 'function', {
    minBridgeVersion,
  });
}

export function localRunnerBridge(): LocalRunnerBridge | null {
  if (localRunnerCapabilityState() !== 'allowed') return null;
  return (window as CairnDesktopWindow).cairnDesktop?.localRunner ?? null;
}

export interface OwnComputerBridge {
  guide: () => Promise<boolean | null>;
  permissions: () => Promise<HostPermissions | null>;
  machineId?: () => Promise<string | null>;
  stepDone?: () => Promise<boolean | null>;
  markStepDone?: () => Promise<boolean | null>;
}

export type OwnComputerStepBridge = Required<OwnComputerBridge>;

export function ownComputerCapabilityState(minBridgeVersion?: number): DesktopCapabilityState {
  const bridge =
    typeof window === 'undefined'
      ? undefined
      : (window as CairnDesktopWindow).cairnDesktop?.ownComputer;
  return desktopCapabilityState('ownComputer', typeof bridge?.permissions === 'function', {
    localOnly: true,
    minBridgeVersion,
  });
}

export function ownComputerBridge(): OwnComputerBridge | undefined {
  if (ownComputerCapabilityState() !== 'allowed') return undefined;
  return (window as CairnDesktopWindow).cairnDesktop?.ownComputer;
}

export function ownComputerStepBridge(): OwnComputerStepBridge | undefined {
  const bridge = ownComputerBridge();
  return bridge?.machineId !== undefined &&
    bridge.stepDone !== undefined &&
    bridge.markStepDone !== undefined
    ? (bridge as OwnComputerStepBridge)
    : undefined;
}

export async function showPendingRollbackNotice(): Promise<void> {
  const updates = desktopUpdates();
  const notify = desktopNotify();
  if (updates === null || notify === null) return;
  const notice = await updates.rollbackNotice();
  if (notice === null) return;
  const t = (source: string, vars?: TVars) =>
    translate(readStoredLocale(safeLocalStorage()), currentEnDict(), source, vars);
  const title = t('Cairn 回滚了更新');
  const line = t('{failed} 未能启动，Cairn 已恢复到 {restored}。', {
    failed: notice.failedVersion,
    restored: notice.restoredVersion,
  });
  notify.show({
    title,
    body: line,
    href: '/app',
    tag: 'update-rollback',
    dialog: {
      title,
      detail: `${line}\n\n${t('失败记录在 {path}。', { path: notice.logPath })}`,
    },
  });
}
