import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import type { DesktopTrayState, NativeTrayItem } from '@cairn/shared';
import { expect, test, vi } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { translate } from '../src/i18n/translate.js';
import type { TrayGroup } from '../src/tray/tray-groups.js';
import { trayMenuForHost, trayMenuModel } from '../src/tray/tray-native.js';

const bridgeSource = readFileSync(
  new URL('../../tauri/src-tauri/src/bridge.js', import.meta.url),
  'utf8',
);

type InvokeCall = { command: string; args: Record<string, unknown> };
type Publish = (menu: unknown, locale: string) => Promise<unknown>;

function loadBridge(): {
  tray: {
    state: () => Promise<DesktopTrayState | null>;
    subscribe: (listener: (state: DesktopTrayState) => void) => () => void;
    publish: Publish;
    setKeepAwake: (mode: string) => Promise<unknown>;
    setRunner: (enabled: boolean) => Promise<unknown>;
    open: (target: unknown) => void;
    onOpened: (listener: () => void) => () => void;
  };
  publish: Publish;
  invocations: InvokeCall[];
  assigns: string[];
  emit: (event: string, payload: unknown) => void;
  errors: unknown[][];
} {
  const invocations: InvokeCall[] = [];
  const assigns: string[] = [];
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  const errors: unknown[][] = [];
  const invoke = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    invocations.push({ command, args });
    if (command === 'get_tray_state') {
      return {
        runner: 'served',
        keepAwake: 'system',
        lidClosedAvailable: false,
        accent: null,
      };
    }
    return null;
  });
  const windowTarget: Record<string, unknown> = {
    location: {
      origin: 'https://cairn.test',
      assign: vi.fn((href: string) => {
        assigns.push(href);
      }),
    },
    __TAURI__: {
      core: { invoke },
      event: {
        listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
          listeners.set(event, cb);
          return () => {
            listeners.delete(event);
          };
        }),
      },
    },
  };
  const context = vm.createContext({
    window: windowTarget,
    document: { hidden: false },
    console: { error: vi.fn((...parts: unknown[]) => errors.push(parts)) },
  });
  vm.runInContext(bridgeSource, context, { filename: 'bridge.js' });
  const desktop = windowTarget.cairnDesktop as
    | {
        tray?: {
          state?: () => Promise<DesktopTrayState | null>;
          subscribe?: (listener: (state: DesktopTrayState) => void) => () => void;
          publish?: Publish;
          setKeepAwake?: (mode: string) => Promise<unknown>;
          setRunner?: (enabled: boolean) => Promise<unknown>;
          open?: (target: unknown) => void;
          onOpened?: (listener: () => void) => () => void;
        };
      }
    | undefined;
  if (
    desktop?.tray?.publish === undefined ||
    desktop.tray.state === undefined ||
    desktop.tray.subscribe === undefined ||
    desktop.tray.setKeepAwake === undefined ||
    desktop.tray.setRunner === undefined ||
    desktop.tray.open === undefined ||
    desktop.tray.onOpened === undefined
  ) {
    throw new Error('bridge did not install tray methods');
  }
  const tray = {
    state: desktop.tray.state.bind(desktop.tray),
    subscribe: desktop.tray.subscribe.bind(desktop.tray),
    publish: desktop.tray.publish.bind(desktop.tray),
    setKeepAwake: desktop.tray.setKeepAwake.bind(desktop.tray),
    setRunner: desktop.tray.setRunner.bind(desktop.tray),
    open: desktop.tray.open.bind(desktop.tray),
    onOpened: desktop.tray.onOpened.bind(desktop.tray),
  };
  return {
    tray,
    publish: tray.publish,
    invocations,
    assigns,
    emit: (event, payload) => {
      listeners.get(event)?.({ payload });
    },
    errors,
  };
}

const NOW = 1_000 * 60 * 60_000;
const t = (key: string, vars?: Record<string, string | number>) => translate('zh', EN, key, vars);

const groups: TrayGroup[] = [
  {
    key: 'waiting',
    label: '等你',
    rows: [{ key: 'q1', title: '用哪个分支？', glyph: 'attention', at: 1, path: '/app?project=p&chat=1' }],
  },
];

const trayState = (extra: Partial<DesktopTrayState> = {}): DesktopTrayState => ({
  runner: 'on',
  keepAwake: 'screen-on',
  lidClosedAvailable: true,
  accent: null,
  ...extra,
});

const input = () => ({
  groups,
  usage: { tokens: '1.2M', quota: { key: 'Claude 额度 {n}%', vars: { n: 72 } } },
  coordinatorBusy: true,
  state: trayState(),
  userName: '本地用户',
  now: NOW,
  t,
});

function flatten(items: readonly unknown[]): Array<Record<string, unknown>> {
  return items.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const record = item as Record<string, unknown>;
    const children = Array.isArray(record.children) ? flatten(record.children) : [];
    return [record, ...children];
  });
}

function sourceItem(menu: { items: readonly unknown[] }, id: string): Record<string, unknown> {
  const item = flatten(menu.items).find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`missing source item ${id}`);
  return item;
}

function traySpecs(invocations: InvokeCall[]): Array<Record<string, unknown>> {
  const call = invocations.find((candidate) => candidate.command === 'set_tray_menu');
  if (call === undefined) throw new Error('set_tray_menu was not invoked');
  const items = call.args.items;
  if (!Array.isArray(items) || items.length === 0) throw new Error('set_tray_menu items is empty');
  return items as Array<Record<string, unknown>>;
}

function specById(specs: Array<Record<string, unknown>>, id: string): Record<string, unknown> {
  const spec = specs.find((candidate) => candidate.id === id);
  if (spec === undefined) throw new Error(`missing tray item ${id}`);
  return spec;
}

function matchesRustTrayMenuItemSpec(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  if (typeof spec.id !== 'string') return false;
  if (!['item', 'check', 'separator'].includes(String(spec.kind))) return false;
  if (spec.label !== undefined && spec.label !== null && typeof spec.label !== 'string') return false;
  if (spec.route !== undefined && spec.route !== null && typeof spec.route !== 'string') return false;
  if (spec.enabled !== undefined && spec.enabled !== null && typeof spec.enabled !== 'boolean') return false;
  if (spec.checked !== undefined && spec.checked !== null && typeof spec.checked !== 'boolean') return false;
  return true;
}

test('publish translates the real NativeTrayMenu wire into Tauri tray item specs', async () => {
  const { publish, invocations } = loadBridge();
  const menu = trayMenuForHost(input());

  await publish(menu, 'zh');

  const specs = traySpecs(invocations);
  expect(specs.length).toBeGreaterThan(0);
  expect(invocations.find((candidate) => candidate.command === 'set_tray_menu')?.args.items).not.toEqual([]);
  expect(specs.every(matchesRustTrayMenuItemSpec)).toBe(true);
  expect(specs.every((spec) => ['item', 'check', 'separator'].includes(String(spec.kind)))).toBe(true);

  expect(specById(specs, 'quit')).toMatchObject({
    id: 'quit',
    kind: 'item',
    label: sourceItem(menu, 'quit').title,
  });
  expect(specById(specs, 'settings')).toMatchObject({ id: 'settings', kind: 'item' });

  const coordinator = specById(specs, 'coordinator');
  expect(coordinator).toMatchObject({ kind: 'item', enabled: true, route: '/app' });
  expect(coordinator.label).toBe('Coordinator · 正在回复');
  expect(specById(specs, 'waiting/q1')).toMatchObject({ kind: 'item', enabled: true, route: '/app?project=p&chat=1' });

  const runnerSource = sourceItem(menu, 'runner') as Extract<NativeTrayItem, { kind: 'switch' }>;
  expect(specById(specs, 'runner')).toMatchObject({
    kind: 'check',
    label: runnerSource.title,
    checked: runnerSource.on,
    enabled: runnerSource.enabled,
  });

  for (const id of ['keep-awake-screen-on', 'keep-awake-system', 'keep-awake-lid-closed']) {
    const source = sourceItem(menu, id) as Extract<NativeTrayItem, { kind: 'choice' }>;
    expect(specById(specs, id)).toMatchObject({
      kind: 'check',
      label: source.title,
      checked: source.on,
      enabled: source.enabled,
    });
  }

  for (const spec of specs) {
    if (spec.kind === 'separator') continue;
    const source = sourceItem(menu, String(spec.id));
    if (spec.id === 'coordinator' || spec.id === 'waiting/q1' || spec.id === 'usage') continue;
    expect(spec.label).toBe(source.title);
  }
});

test('publish expands a nested disclosure into a disabled heading followed by check items', async () => {
  const { publish, invocations } = loadBridge();
  const menu = trayMenuModel(input());

  await publish(menu, 'zh');

  const specs = traySpecs(invocations);
  const disclosure = specById(specs, 'keep-awake');
  expect(disclosure).toMatchObject({ kind: 'item', enabled: false, label: '保持唤醒' });
  for (const child of (sourceItem(menu, 'keep-awake').children ?? []) as Array<Record<string, unknown>>) {
    expect(specById(specs, String(child.id))).toMatchObject({
      kind: 'check',
      label: child.title,
      checked: child.on,
      enabled: child.enabled,
    });
  }
});

test('publish rejects a malformed menu instead of blanking the tray', async () => {
  const { publish, invocations, errors } = loadBridge();

  await publish({ label: 'Cairn' }, 'zh');

  expect(invocations.filter((candidate) => candidate.command === 'set_tray_menu')).toEqual([]);
  expect(errors.length).toBeGreaterThan(0);
});

test('tray state queries get_tray_state and subscribes to cairn:tray-state', async () => {
  const { tray, invocations, emit } = loadBridge();

  const initial = await tray.state();
  expect(initial).toEqual({
    runner: 'served',
    keepAwake: 'system',
    lidClosedAvailable: false,
    accent: null,
  });
  expect(invocations.some((candidate) => candidate.command === 'get_tray_state')).toBe(true);

  const updates: DesktopTrayState[] = [];
  const unsub = tray.subscribe((next) => {
    updates.push(next);
  });
  await Promise.resolve();
  emit('cairn:tray-state', {
    runner: 'on',
    keepAwake: 'screen-on',
    lidClosedAvailable: false,
    accent: null,
  });
  expect(updates).toEqual([
    {
      runner: 'on',
      keepAwake: 'screen-on',
      lidClosedAvailable: false,
      accent: null,
    },
  ]);
  unsub();
});

test('tray actions forward keep-awake modes, runner toggle, and app navigation', async () => {
  const { tray, invocations, assigns } = loadBridge();

  await tray.setKeepAwake('screen-on');
  await tray.setKeepAwake('lid-closed');
  await tray.setKeepAwake('system');
  await tray.setRunner(false);
  tray.open({ kind: 'path', path: '/app/usage' });
  tray.open({ kind: 'command', command: 'settings' });

  expect(invocations).toEqual([
    { command: 'toggle_keep_awake', args: { mode: 'screen-on', enabled: true } },
    { command: 'toggle_keep_awake', args: { mode: 'lid-closed', enabled: true } },
    { command: 'toggle_keep_awake', args: { mode: 'system', enabled: false } },
    { command: 'set_runner_enabled', args: { enabled: false } },
  ]);
  expect(assigns).toEqual(['/app/usage', '/app/settings']);
});

test('tray onOpened subscribes to cairn:tray-opened for immediate refresh on tray click', async () => {
  const { tray, emit } = loadBridge();
  const opened = vi.fn();
  const unsub = tray.onOpened(opened);
  await Promise.resolve();

  emit('cairn:tray-opened', null);
  expect(opened).toHaveBeenCalledTimes(1);

  unsub();
  emit('cairn:tray-opened', null);
  expect(opened).toHaveBeenCalledTimes(1);
});
