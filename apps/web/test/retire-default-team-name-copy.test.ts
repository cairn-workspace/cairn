import type { RunnerBootstrapJob, TailnetDiscovery } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import * as coreFixtures from '../src/fixtures/core.js';
import * as allFixtures from '../src/fixtures/fixtures.js';
import { EN } from '../src/i18n/en.js';
import type { Locale } from '../src/i18n/locale.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateMachineDialog } from '../src/resources/create-machine-dialog.js';
import { TailnetRunnerWizard } from '../src/resources/tailnet-runner-wizard.js';
import { MachineAuthorizePage } from '../src/routes/machine-authorize-page.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: 'dialog-btn',
  DIALOG_TITLE_CLS: 'dialog-title',
  DialogShell: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) =>
    createElement('div', { 'data-testid': 'mock-dialog' }, children, footer),
}));

const mountedRoots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
});

const FORBIDDEN = [
  "Owner's team",
  "Xmon Dai's team",
  '加入团队',
  '你的团队',
  'Join team',
  'join your team',
  'Could not join the team',
];

function decodeHtmlEntities(html: string): string {
  return html
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function assertCleanText(text: string): void {
  const decoded = decodeHtmlEntities(text);
  for (const phrase of FORBIDDEN) {
    expect(decoded).not.toContain(phrase);
  }
}

class DomText {
  parentNode: DomEl | null = null;
  constructor(public nodeValue: string) {}
  get textContent() {
    return this.nodeValue;
  }
  set textContent(value: string) {
    this.nodeValue = value;
  }
}

class DomEvent {
  defaultPrevented = false;
  cancelBubble = false;
  target: DomEl | null = null;
  currentTarget: DomEl | null = null;
  button = 0;
  buttons = 1;
  detail = 1;
  constructor(readonly type: string, init: { bubbles?: boolean; button?: number } = {}) {
    if (init.button !== undefined) this.button = init.button;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
}

class DomEl {
  nodeType = 1;
  childNodes: (DomEl | DomText)[] = [];
  attributes = new Map<string, string>();
  parentNode: DomEl | null = null;
  ownerDocument: DomDoc | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  disabled = false;
  tabIndex = 0;
  value = '';
  offsetLeft = 0;
  offsetTop = 0;
  offsetWidth = 80;
  offsetHeight = 28;
  className = '';
  style: Record<string, string> = {};
  constructor(readonly tagName: string) {}
  get nodeName() {
    return this.tagName;
  }
  get parentElement(): DomEl | null {
    return this.parentNode;
  }
  get firstChild(): DomEl | DomText | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = value ? [new DomText(value)] : [];
  }
  get isConnected() {
    let cur: DomEl | null = this;
    while (cur) {
      if (cur.nodeType === 9) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child: DomEl | DomText) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: DomEl | DomText, ref: DomEl | DomText | null) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const idx = ref === null ? this.childNodes.length : this.childNodes.indexOf(ref);
    this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child);
    return child;
  }
  removeChild(child: DomEl | DomText) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: DomEvent) {
    event.target = this;
    const chain: DomEl[] = [];
    for (let cur: DomEl | null = this; cur; cur = cur.parentNode) chain.push(cur);
    for (const node of chain) {
      if (event.cancelBubble) break;
      event.currentTarget = node;
      for (const fn of [...(node.listeners.get(event.type) ?? [])]) fn(event);
    }
    return !event.defaultPrevented;
  }
  contains(other: DomEl | DomText | null) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 80, bottom: 28, width: 80, height: 28 };
  }
  focus() {}
  querySelectorAll(selector: string): DomEl[] {
    const out: DomEl[] = [];
    const visit = (node: DomEl) => {
      for (const child of node.childNodes) {
        if (child instanceof DomEl) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  matches(selector: string): boolean {
    if (selector === '[role="tab"]') return this.getAttribute('role') === 'tab';
    if (selector.startsWith('[data-testid="') && selector.endsWith('"]')) {
      return this.getAttribute('data-testid') === selector.slice(14, -2);
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
}

class DomDoc extends DomEl {
  defaultView: unknown = globalThis;
  readonly body = new DomEl('BODY');
  readonly documentElement = new DomEl('HTML');
  activeElement: DomEl | null = null;
  constructor() {
    super('#document');
    this.nodeType = 9;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    const el = new DomEl(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    return new DomText(text);
  }
  createEvent() {
    return new DomEvent('click');
  }
}

function wrapProviders(locale: Locale, initialEntry: string, child: ReactNode): ReactNode {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  return createElement(I18nProvider, {
    initialLocale: locale,
    children: createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        initialEntries: [initialEntry],
        children: createElement(LiveDataContext.Provider, {
          value: {
            live: false,
            teamId: 'team_1',
            userName: 'ian',
            user: { displayName: 'ian', avatarUrl: null },
            team: { id: 'team_1', name: "Owner's team" },
          } as never,
          children: child,
        }),
      }),
    }),
  });
}

function renderWithLocale(locale: Locale, initialEntry: string, child: ReactNode): string {
  vi.stubGlobal('window', { location: { origin: 'http://127.0.0.1:8787' } });
  return renderToStaticMarkup(wrapProviders(locale, initialEntry, child));
}

async function mountWithLocale(locale: Locale, initialEntry: string, child: ReactNode) {
  const doc = new DomDoc();
  const win: Record<string, unknown> = {
    location: {
      origin: 'http://127.0.0.1:8787',
      pathname: '/app/resources/machines',
      href: 'http://127.0.0.1:8787/app/resources/machines',
    },
    document: doc,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    HTMLElement: DomEl,
    HTMLIFrameElement: class HTMLIFrameElement {},
    HTMLInputElement: DomEl,
    HTMLButtonElement: DomEl,
    SVGElement: DomEl,
    Element: DomEl,
    Node: DomEl,
    Text: DomText,
    Event: DomEvent,
    MouseEvent: DomEvent,
    PointerEvent: DomEvent,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  doc.defaultView = win;
  for (const [key, val] of Object.entries({
    document: doc,
    window: win,
    ...win,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    vi.stubGlobal(key, val);
  }
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mountedRoots.push(root);
  await act(async () => {
    root.render(wrapProviders(locale, initialEntry, child));
  });
  return {
    host,
    text: () => host.textContent,
    clickTab: async (label: string) => {
      const tab = host.querySelectorAll('[role="tab"]').find((node) => node.textContent.includes(label));
      if (!tab) throw new Error(`Tab not found: ${label}`);
      await act(async () => {
        tab.dispatchEvent(new DomEvent('pointerdown', { bubbles: true, button: 0 }));
        tab.dispatchEvent(new DomEvent('mousedown', { bubbles: true, button: 0 }));
        tab.dispatchEvent(new DomEvent('click', { bubbles: true, button: 0 }));
      });
    },
  };
}

function tailnetDiscovery(job: RunnerBootstrapJob | null = null): TailnetDiscovery {
  return {
    state: 'ready',
    peers: [
      {
        id: 'peer-1',
        name: 'tw-dev',
        os: 'linux',
        online: true,
        lastSeen: Date.now(),
        sshHostKeys: [],
        readiness: 'ready',
        reason: 'ready',
        enrolledMachineId: null,
      },
    ],
    jobs: job === null ? [] : [job],
  };
}

function tailnetJob(overrides: Partial<RunnerBootstrapJob> = {}): RunnerBootstrapJob {
  return {
    id: 'job-1',
    peerId: 'peer-1',
    peerName: 'tw-dev',
    os: 'linux',
    status: 'enrolling',
    step: 'enrolling',
    errorKind: null,
    message: null,
    consentUrl: null,
    installPath: '~/.cairn/versions/0.1.0',
    version: '0.1.0',
    service: null,
    machineId: null,
    enrollmentId: null,
    loginUser: 'xmon',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('Runner pairing surfaces retire default single-user team name copy', () => {
  test.each<Locale>(['zh', 'en'])(
    'CreateMachineDialog (%s) desktop and CLI tabs and fixture exports omit team names and team-joining copy',
    async (locale) => {
      const dialogHtml = renderWithLocale(
        locale,
        '/app/resources/machines?scenario=06',
        createElement(CreateMachineDialog, {
          open: true,
          onClose: () => {},
          teamId: 'team_1',
        }),
      );
      assertCleanText(dialogHtml);
      expect(decodeHtmlEntities(dialogHtml)).toContain(
        locale === 'zh' ? '会自动作为执行机接入' : 'automatically connects as a Runner',
      );
      expect('TEAM_NAME' in coreFixtures).toBe(false);
      expect('TEAM_NAME' in allFixtures).toBe(false);

      const mounted = await mountWithLocale(
        locale,
        '/app/resources/machines?scenario=06',
        createElement(CreateMachineDialog, {
          open: true,
          onClose: () => {},
          teamId: 'team_1',
        }),
      );
      await mounted.clickTab(locale === 'zh' ? '仅装命令行' : 'CLI only');
      assertCleanText(mounted.text());
      expect(mounted.text()).toContain(
        locale === 'zh'
          ? '终端会显示一个批准码。把它填在下面，确认把那台电脑接入当前 Cairn 主机。'
          : 'The terminal shows an approval code. Enter it below to connect that computer to this Cairn host.',
      );
    },
  );

  test.each<Locale>(['zh', 'en'])(
    'TailnetRunnerWizard (%s) uses Runner registration copy in chooser, progress, and failure',
    async (locale) => {
      const chooserHtml = renderWithLocale(
        locale,
        '/app/resources/machines',
        createElement(TailnetRunnerWizard, {
          open: true,
          discovery: tailnetDiscovery(),
          loading: false,
          onClose: () => {},
          onManual: () => {},
        }),
      );
      assertCleanText(chooserHtml);
      expect(decodeHtmlEntities(chooserHtml)).toContain(
        locale === 'zh'
          ? '选一台电脑，Cairn 会安装、配对并启动，通常一到两分钟。'
          : 'Choose a computer. Cairn installs, pairs and starts it, usually in one to two minutes.',
      );

      const enrolling = await mountWithLocale(
        locale,
        '/app/resources/machines',
        createElement(TailnetRunnerWizard, {
          open: true,
          discovery: tailnetDiscovery(tailnetJob()),
          loading: false,
          onClose: () => {},
          onManual: () => {},
        }),
      );
      assertCleanText(enrolling.text());
      expect(enrolling.text()).toContain(
        locale === 'zh' ? '注册为执行机' : 'Register the Runner',
      );

      const failed = await mountWithLocale(
        locale,
        '/app/resources/machines',
        createElement(TailnetRunnerWizard, {
          open: true,
          discovery: tailnetDiscovery(
            tailnetJob({ status: 'failed', errorKind: 'remote-command' }),
          ),
          loading: false,
          onClose: () => {},
          onManual: () => {},
        }),
      );
      assertCleanText(failed.text());
      expect(failed.text()).toContain(
        locale === 'zh' ? '注册执行机时失败' : 'Could not register the Runner',
      );
    },
  );

  test.each<Locale>(['zh', 'en'])(
    'MachineAuthorizePage (%s) and EN dictionary retire team-joining wording',
    (locale) => {
      const authorizeHtml = renderWithLocale(
        locale,
        '/app/machines/authorize?enroll=enroll-1',
        createElement(MachineAuthorizePage),
      );
      assertCleanText(authorizeHtml);
      expect(decodeHtmlEntities(authorizeHtml)).toContain(
        locale === 'zh'
          ? '有一台执行机请求接入当前 Cairn 主机。'
          : 'A Runner is asking to connect to this Cairn host.',
      );
      const retiredKeys = Object.entries(EN).filter(
        ([k, v]) =>
          k.includes('加入团队') ||
          k.includes('你的团队') ||
          v.includes('Join team') ||
          v.includes('join your team') ||
          v.includes('Could not join the team'),
      );
      expect(retiredKeys).toEqual([]);
    },
  );
});
