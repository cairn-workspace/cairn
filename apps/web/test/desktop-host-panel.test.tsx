import { createElement as h, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostBridge, DesktopHostStatus } from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { DesktopHostPanel } from '../src/resources/desktop-host-panel.js';

const harness = vi.hoisted(() => ({
  bridge: null as DesktopHostBridge | null,
  buttons: new Map<string, { onClick?: () => void; disabled?: boolean }>(),
  inputs: new Map<
    string,
    {
      value?: string;
      onChange?: (e: { target: { value: string } }) => void;
      spellCheck?: boolean;
      disabled?: boolean;
    }
  >(),
  confirmHandler: null as (() => void) | null,
  residentDisabled: false,
  formSubmit: null as ((e: FormEvent) => void) | null,
}));

vi.mock('../src/desktop-shell.js', () => ({
  desktopHost: () => harness.bridge,
  useDesktopLocaleSync: () => {},
}));
vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: 't1' }),
}));
vi.mock('../src/api/hooks.js', () => ({
  useServerVersion: () => ({ isPending: true, data: undefined }),
}));
vi.mock('../src/components/ui/toaster.js', () => ({
  toastError: vi.fn(),
}));
vi.mock('../src/components/settings-list.js', () => ({
  SettingsPanel: ({ header, children }: { header: ReactNode; children: ReactNode }) =>
    h('section', null, header, children),
}));
vi.mock('../src/components/toggle-switch.js', () => ({
  ToggleSwitch: ({ disabled }: { disabled?: boolean }) => {
    harness.residentDisabled = Boolean(disabled);
    return null;
  },
}));
vi.mock('../src/components/ui/badge.js', () => ({
  Badge: () => null,
}));
vi.mock('../src/components/ui/separator.js', () => ({
  Separator: () => null,
}));
vi.mock('../src/components/ui/input.js', () => ({
  Input: (props: {
    'aria-label'?: string;
    value?: string;
    onChange?: (e: { target: { value: string } }) => void;
    spellCheck?: boolean;
    disabled?: boolean;
  }) => {
    if (props['aria-label']) {
      harness.inputs.set(props['aria-label'], {
        ...(props.value !== undefined ? { value: props.value } : {}),
        ...(props.onChange !== undefined ? { onChange: props.onChange } : {}),
        ...(props.spellCheck !== undefined ? { spellCheck: props.spellCheck } : {}),
        ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
      });
    }
    return null;
  },
}));
vi.mock('../src/components/ui/button.js', () => ({
  Button: (props: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    type?: string;
  }) => {
    const label = typeof props.children === 'string' ? props.children : (props.type ?? 'btn');
    harness.buttons.set(label, {
      ...(props.onClick !== undefined ? { onClick: props.onClick } : {}),
      ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
    });
    return null;
  },
}));
vi.mock('../src/components/ui/alert-dialog-shell.js', () => ({
  AlertDialogShell: ({ open, footer }: { open: boolean; footer: ReactNode }) =>
    open ? footer : null,
  AlertDialogActions: ({ onConfirm }: { onConfirm: () => void }) => {
    harness.confirmHandler = onConfirm;
    return null;
  },
}));

class El {
  nodeType = 1;
  ownerDocument: Doc | null = null;
  childNodes: El[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, ((e: unknown) => void)[]>();
  constructor(public tagName: string) {}
  appendChild(child: El) {
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: El) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    return child;
  }
  insertBefore(child: El, before: El | null) {
    const i = before ? this.childNodes.indexOf(before) : -1;
    if (i >= 0) this.childNodes.splice(i, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  findTag(tag: string): El | null {
    if (this.tagName === tag) return this;
    for (const c of this.childNodes) {
      const hit = c.findTag(tag);
      if (hit) return hit;
    }
    return null;
  }
}

class TextNode extends El {
  override nodeType = 3;
  constructor(public data: string) {
    super('#text');
  }
}

class Doc extends El {
  override nodeType = 9;
  documentElement: El;
  body: El | null = null;
  defaultView: typeof globalThis | null = null;
  activeElement: El | null = null;
  constructor() {
    super('#document');
    this.documentElement = this.createElement('html');
  }
  createElement(tag: string) {
    const el = new El(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    const n = new TextNode(text);
    n.ownerDocument = this;
    return n;
  }
}

const INITIAL_STATUS: DesktopHostStatus = {
  activeId: 'local',
  connections: [
    { id: 'local', kind: 'local', name: 'This computer', url: null },
    { id: 'remote-1', kind: 'remote', name: 'Studio Mac', url: 'https://studio.example' },
  ],
  residentSupported: true,
  residentInstalled: false,
  attachedToResident: false,
};

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('DesktopHostPanel', () => {
  let root: ReturnType<typeof createRoot> | undefined;

  afterEach(async () => {
    flushSync(() => root?.unmount());
    root = undefined;
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    harness.bridge = null;
    harness.buttons.clear();
    harness.inputs.clear();
    harness.confirmHandler = null;
    harness.residentDisabled = false;
    harness.formSubmit = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountPanel(bridge: DesktopHostBridge) {
    harness.bridge = bridge;
    const document = new Doc();
    const host = document.createElement('div');
    document.body = host;
    document.defaultView = globalThis;
    document.appendChild(host);
    for (const [k, v] of Object.entries({
      document,
      HTMLElement: El,
      Element: El,
      HTMLIFrameElement: class HTMLIFrameElement {},
      window: globalThis,
    })) {
      vi.stubGlobal(k, v);
    }
    root = createRoot(host as unknown as HTMLElement);
    flushSync(() => {
      root?.render(h(I18nProvider, { initialLocale: 'zh', children: h(DesktopHostPanel) }));
    });
    return host;
  }

  it('releases busy state when bridge.switch resolves without reloading the page', async () => {
    const switchFn = vi.fn().mockResolvedValue(null);
    mountPanel({
      status: vi.fn().mockResolvedValue(INITIAL_STATUS),
      addRemote: vi.fn().mockResolvedValue(null),
      removeRemote: vi.fn().mockResolvedValue(INITIAL_STATUS),
      switch: switchFn,
      setResident: vi.fn().mockResolvedValue(INITIAL_STATUS),
    });
    await flushMicrotasks();

    flushSync(() => harness.buttons.get('切换')?.onClick?.());
    expect(harness.confirmHandler).not.toBeNull();
    flushSync(() => harness.confirmHandler?.());
    await flushMicrotasks();

    expect(switchFn).toHaveBeenCalledWith('remote-1');
    expect(harness.residentDisabled).toBe(false);
    expect(harness.buttons.get('切换')?.disabled).toBe(false);
  });

  it('sets spellCheck={false} on the remote host URL input and catches status IPC failure on mount', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      mountPanel({
        status: vi.fn().mockRejectedValue(new Error('ipc offline')),
        addRemote: vi.fn(),
        removeRemote: vi.fn(),
        switch: vi.fn(),
        setResident: vi.fn(),
      });
      await flushMicrotasks();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    flushSync(() => root?.unmount());
    root = undefined;

    mountPanel({
      status: vi.fn().mockResolvedValue(INITIAL_STATUS),
      addRemote: vi.fn().mockResolvedValue(null),
      removeRemote: vi.fn().mockResolvedValue(INITIAL_STATUS),
      switch: vi.fn().mockResolvedValue(null),
      setResident: vi.fn().mockResolvedValue(INITIAL_STATUS),
    });
    await flushMicrotasks();

    flushSync(() => harness.buttons.get('连接远程主机')?.onClick?.());
    expect(harness.inputs.get('主机地址')?.spellCheck).toBe(false);
  });
});
