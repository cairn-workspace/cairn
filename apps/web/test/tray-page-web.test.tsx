import { createElement as h, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { TrayPage } from '../src/tray/tray-page.js';

const harness = vi.hoisted(() => ({
  groups: [
    {
      key: 'machine:m1',
      label: 'Mac mini',
      literal: true,
      rows: [
        {
          key: 't1',
          title: '修托盘菜单',
          glyph: 'working' as const,
          at: 1,
          path: '/app?project=p&chat=t1',
        },
      ],
    },
  ],
  usage: { tokens: '1.2M' } as { tokens: string } | null,
  coordinatorBusy: false,
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({
    live: true,
    teamId: 'team-1',
    userName: 'ian',
    user: { displayName: 'ian', avatarUrl: null },
  }),
}));

vi.mock('../src/desktop-shell.js', () => ({
  desktopTray: () => null,
}));

vi.mock('../src/tray/tray-sync.js', () => ({
  useTrayBridgeState: () => ({ state: null, stateReady: true }),
  useTrayData: () => ({
    groups: harness.groups,
    usage: harness.usage,
    coordinatorBusy: harness.coordinatorBusy,
    now: 1_700_000_000_000,
  }),
  usePublishTrayMenu: () => {},
}));

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({
    children,
    onClick,
    className,
    disabled,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    className?: string;
    disabled?: boolean;
    [k: string]: unknown;
  }) =>
    h(
      'button',
      {
        type: 'button',
        className,
        disabled,
        onClick,
        'data-testid': rest['data-testid'],
        'aria-label': rest['aria-label'],
      },
      children,
    ),
}));

vi.mock('../src/components/ui/switch.js', () => ({
  Switch: ({ checked, ...rest }: { checked?: boolean; [k: string]: unknown }) =>
    h('input', {
      type: 'checkbox',
      role: 'switch',
      checked: Boolean(checked),
      readOnly: true,
      'data-testid': rest['data-testid'],
      'aria-label': rest['aria-label'],
    }),
}));

vi.mock('../src/components/ui/input.js', () => ({
  Input: (props: Record<string, unknown>) => h('input', props),
}));

vi.mock('../src/components/ui/seeded-avatar.js', () => ({
  SeededAvatar: ({ name }: { name: string }) => h('span', null, name),
}));

vi.mock('../src/components/brand-glyph.js', () => ({
  BrandGlyph: () => h('span', null, 'brand'),
}));

vi.mock('../src/components/machine-label.js', () => ({
  MachineIcon: () => h('span', null, 'machine'),
}));

vi.mock('../src/components/status-glyph.js', () => ({
  StatusGlyph: () => h('span', null, 'status'),
}));

class El {
  nodeType = 1;
  ownerDocument: Doc | null = null;
  childNodes: El[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  props: Record<string, unknown> = {};
  onClick: (() => void) | undefined;
  disabled = false;
  private text = '';
  constructor(public tagName: string) {}
  get textContent() {
    return this.childNodes.length > 0 ? this.childNodes.map(textOf).join('') : this.text;
  }
  set textContent(v: string) {
    this.text = String(v);
    this.childNodes = [];
  }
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
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  addEventListener() {}
  removeEventListener() {}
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

function textOf(node: El): string {
  if (node instanceof TextNode) return node.data;
  return node.textContent;
}

function findAll(node: El, pred: (el: El) => boolean): El[] {
  const hits: El[] = [];
  if (pred(node)) hits.push(node);
  for (const child of node.childNodes) {
    hits.push(...findAll(child, pred));
  }
  return hits;
}

function clickButton(button: El) {
  const reactPropsKey = Object.keys(button).find((k) => k.startsWith('__reactProps$'));
  const props = reactPropsKey
    ? (Reflect.get(button, reactPropsKey) as { onClick?: (ev: unknown) => void } | undefined)
    : undefined;
  expect(button.attrs.has('disabled')).toBe(false);
  flushSync(() => {
    props?.onClick?.({ preventDefault() {}, stopPropagation() {} });
  });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function mountElRoot(host: unknown): ReturnType<typeof createRoot> {
  return createRoot(host as HTMLElement);
}

describe('TrayPage in plain browser (bridge === null)', () => {
  let root: ReturnType<typeof createRoot> | undefined;

  afterEach(async () => {
    flushSync(() => root?.unmount());
    root = undefined;
    await flushMicrotasks();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderWebTray() {
    const document = new Doc();
    const host = document.createElement('div');
    document.body = host;
    document.defaultView = globalThis;
    document.appendChild(host);
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('HTMLElement', El);
    vi.stubGlobal('Element', El);
    vi.stubGlobal('HTMLIFrameElement', class HTMLIFrameElement {});
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' });

    let currentPath = '';
    function LocationProbe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }

    root = mountElRoot(host);
    flushSync(() => {
      root?.render(
        h(I18nProvider, {
          initialLocale: 'zh',
          children: h(MemoryRouter, {
            initialEntries: ['/tray'],
            children: [h(TrayPage, { key: 'tray' }), h(LocationProbe, { key: 'loc' })],
          }),
        }),
      );
    });

    return {
      host,
      getPath: () => currentPath,
    };
  }

  it('hides desktop-only controls, constrains web card width class, and navigates on click', async () => {
    const { host, getPath } = renderWebTray();
    const popover = findAll(host, (el) => el.getAttribute('data-testid') === 'tray-popover')[0];
    expect(popover).toBeDefined();
    const cls = popover?.getAttribute('class') ?? '';
    expect(cls).toContain('tray-pop-web');
    expect(cls).toContain('tray-pop-opaque');

    expect(findAll(host, (el) => el.getAttribute('data-testid') === 'tray-runner')).toHaveLength(0);
    expect(findAll(host, (el) => el.getAttribute('data-testid') === 'tray-quit')).toHaveLength(0);
    const fullText = textOf(host);
    expect(fullText).not.toContain('保持唤醒');
    expect(fullText).not.toContain('Stay awake');
    expect(fullText).not.toContain('正在启动');
    expect(fullText).not.toContain('Starting');

    const buttons = findAll(host, (el) => el.tagName === 'BUTTON');
    const coordBtn = buttons.find((b) => textOf(b).includes('Coordinator'));
    const taskBtn = buttons.find((b) => textOf(b).includes('修托盘菜单'));
    const usageBtn = buttons.find((b) => b.getAttribute('data-testid') === 'tray-usage');
    const settingsBtn = buttons.find((b) => b.getAttribute('data-testid') === 'tray-settings');

    expect(coordBtn).toBeDefined();
    expect(taskBtn).toBeDefined();
    expect(usageBtn).toBeDefined();
    expect(settingsBtn).toBeDefined();

    if (!coordBtn || !taskBtn || !usageBtn || !settingsBtn) throw new Error('missing buttons');
    clickButton(coordBtn);
    await vi.waitFor(() => expect(getPath()).toBe('/app'));
    clickButton(taskBtn);
    await vi.waitFor(() => expect(getPath()).toBe('/app?project=p&chat=t1'));
    clickButton(usageBtn);
    await vi.waitFor(() => expect(getPath()).toBe('/app/usage'));
    clickButton(settingsBtn);
    await vi.waitFor(() => expect(getPath()).toBe('/app/settings'));
  });
});
