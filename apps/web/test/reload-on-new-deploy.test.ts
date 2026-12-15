import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { WebDeployRefreshButton } from '../src/board/web-deploy-refresh-button.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  entryScriptOf,
  newDeployPrompt,
  reloadOnNewDeploy,
  resetNewDeployPromptForTest,
} from '../src/stale-build-reload.js';

function harness(options: {
  latest: () => Promise<string | null>;
  visible?: boolean;
  busy?: boolean;
}) {
  const target = new EventTarget();
  const windowTarget = new EventTarget();
  const activityTarget = new EventTarget();
  const reload = vi.fn();
  const prepareReload = vi.fn();
  const ticks: (() => void)[] = [];
  const navListeners = new Set<() => void>();
  const timers = new Map<number, { run: () => void; at: number }>();
  let nextTimerId = 1;
  const state = {
    visible: options.visible ?? true,
    busy: options.busy ?? false,
    now: 1_000_000,
  };
  const onNewBuild = vi.fn();
  const dispose = reloadOnNewDeploy({
    target,
    windowTarget,
    activityTarget,
    currentEntry: '/assets/index-OLD.js',
    latestEntry: options.latest,
    visible: () => state.visible,
    busy: () => state.busy,
    reload,
    prepareReload,
    onNewBuild,
    every: (run) => {
      ticks.push(run);
    },
    subscribeNavigation: (onNavigate) => {
      navListeners.add(onNavigate);
      return () => {
        navListeners.delete(onNavigate);
      };
    },
    setTimer: (run, ms) => {
      const id = nextTimerId++;
      timers.set(id, { run, at: state.now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      timers.delete(id as unknown as number);
    },
  });
  const settle = () => Promise.resolve().then(() => Promise.resolve());
  const advanceTimers = async (ms: number) => {
    const end = state.now + ms;
    while (true) {
      let dueId: number | null = null;
      let dueEntry: { run: () => void; at: number } | null = null;
      for (const [id, entry] of timers) {
        if (entry.at <= end && (dueEntry === null || entry.at < dueEntry.at)) {
          dueId = id;
          dueEntry = entry;
        }
      }
      if (dueId === null || dueEntry === null) break;
      timers.delete(dueId);
      state.now = Math.max(state.now, dueEntry.at);
      dueEntry.run();
      await settle();
    }
    state.now = end;
  };
  return {
    state,
    reload,
    prepareReload,
    onNewBuild,
    dispose,
    tick: async () => {
      for (const run of ticks) run();
      await settle();
    },
    show: async () => {
      state.visible = true;
      target.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
    hide: async () => {
      state.visible = false;
      target.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
    blur: async () => {
      windowTarget.dispatchEvent(new Event('blur'));
      await settle();
    },
    activity: (type = 'keydown') => {
      activityTarget.dispatchEvent(new Event(type));
    },
    navigate: async () => {
      for (const listener of navListeners) listener();
      await advanceTimers(0);
    },
    advanceTimers,
  };
}

afterEach(() => {
  resetNewDeployPromptForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('never forces a document reload across ticks, visibility changes, blur, idle timers, or route navigation', async () => {
  const tab = harness({ latest: async () => '/assets/index-NEW.js', visible: true });

  await tab.tick();
  expect(tab.onNewBuild).toHaveBeenCalledWith('/assets/index-NEW.js');

  await tab.navigate();
  await tab.blur();
  await tab.hide();
  await tab.show();
  tab.activity('keydown');
  await tab.advanceTimers(60_000);

  expect(tab.reload).not.toHaveBeenCalled();
  expect(tab.prepareReload).not.toHaveBeenCalled();
  tab.dispose();
});

test('same build, missing entry, or failed fetch never flags a pending update or reloads', async () => {
  for (const latest of [
    async () => '/assets/index-OLD.js',
    () => Promise.reject(new Error('offline')),
    async () => null,
  ]) {
    const tab = harness({ latest, visible: false });
    await tab.tick();
    await tab.show();
    await tab.blur();
    await tab.navigate();
    await tab.advanceTimers(20_000);
    expect(tab.onNewBuild).not.toHaveBeenCalled();
    expect(tab.reload).not.toHaveBeenCalled();
    expect(tab.prepareReload).not.toHaveBeenCalled();
    tab.dispose();
  }
});

test('notifies only when a newer distinct build deploys and refreshes explicitly in order', async () => {
  const order: string[] = [];
  let latestEntry = '/assets/index-NEW-1.js';
  const tab = harness({ latest: async () => latestEntry, visible: true });
  tab.prepareReload.mockImplementation(() => order.push('prepare'));
  tab.reload.mockImplementation(() => order.push('reload'));

  await tab.tick();
  expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW-1.js');

  await tab.show();
  expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW-1.js');

  latestEntry = '/assets/index-NEW-2.js';
  await tab.tick();
  expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW-2.js');

  newDeployPrompt.refresh();
  expect(order).toEqual(['prepare', 'reload']);
  tab.dispose();
});

test('renders a pending web deploy as a small sidebar refresh button, never a bottom bar', () => {
  vi.stubGlobal('window', {});
  const renderButton = () =>
    renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(WebDeployRefreshButton, {
          iconClassName: 'icon',
          idleClassName: 'idle',
        }),
      }),
    );
  expect(renderButton()).toBe('');

  newDeployPrompt.mark('/assets/index-NEW.js', {
    refresh: () => {},
  });
  const activeHtml = renderButton();
  expect(activeHtml).toContain('data-testid="new-deploy-refresh"');
  expect(activeHtml).toContain('data-status="ready"');
  expect(activeHtml).toContain('data-slot="new-deploy-mark"');
  expect(activeHtml).toContain('data-slot="new-deploy-icon"');
  expect(activeHtml).toContain('页面已有新版本');
  expect(activeHtml).toContain('刷新页面');
  expect(activeHtml).not.toContain('remote-update-bar');
});

test('the entry script is read from the served index page, not from other scripts', () => {
  const html =
    '<head><script src="/boot-skeleton.js"></script><link rel="modulepreload" href="/assets/index-AAA.js"><script type="module" crossorigin src="/assets/index-C2NJl_Vf.js"></script></head>';
  expect(entryScriptOf(html)).toBe('/assets/index-C2NJl_Vf.js');
  expect(entryScriptOf('<SCRIPT TYPE="module" SRC="/assets/index-UPPER.js"></SCRIPT>')).toBe(
    '/assets/index-UPPER.js',
  );
  expect(entryScriptOf('<script type="module" src="/src/main.tsx"></script>')).toBeNull();
});
