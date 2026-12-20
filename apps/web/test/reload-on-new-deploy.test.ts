import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { attachFile } from '../src/api/attachments.js';
import { WebDeployRefreshButton } from '../src/board/web-deploy-refresh-button.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  entryScriptOf,
  holdReload,
  holdReloadWhileMutating,
  NEW_DEPLOY_QUIET_MS,
  newDeployPrompt,
  reloadOnNewDeploy,
  resetNewDeployPromptForTest,
} from '../src/stale-build-reload.js';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

interface FakeField {
  tagName?: string;
  type?: string;
  value?: string;
  textContent?: string;
  isContentEditable?: boolean;
  isConnected: boolean;
  closest: (selector: string) => unknown;
}

function field(
  shape: Omit<FakeField, 'isConnected' | 'closest'>,
  { reloadSafe = false } = {},
): FakeField {
  return {
    ...shape,
    isConnected: true,
    closest: (selector) => (reloadSafe && selector === '[data-reload-safe]' ? {} : null),
  };
}

function harness(options: {
  latest: () => Promise<string | null>;
  visible?: boolean;
  focused?: boolean;
  storage?: Storage | null;
  currentEntry?: string;
}) {
  const target = new EventTarget();
  const windowTarget = new EventTarget();
  const reload = vi.fn();
  const prepareReload = vi.fn();
  const ticks: (() => void)[] = [];
  const timers = new Map<number, { run: () => void; at: number }>();
  let nextTimerId = 1;
  const state = {
    visible: options.visible ?? true,
    focused: options.focused ?? true,
    focusInFrame: false,
    openLayer: false,
    now: 1_000_000,
  };
  const storage = options.storage === undefined ? memoryStorage() : options.storage;
  const onNewBuild = vi.fn();
  const dispose = reloadOnNewDeploy({
    target,
    windowTarget,
    currentEntry: options.currentEntry ?? '/assets/index-OLD.js',
    latestEntry: options.latest,
    visible: () => state.visible,
    focused: () => state.focused,
    focusInFrame: () => state.focusInFrame,
    openLayer: () => state.openLayer,
    storage,
    now: () => state.now,
    reload,
    prepareReload,
    onNewBuild,
    every: (run) => {
      ticks.push(run);
      return undefined;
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
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    const end = state.now + ms;
    while (true) {
      let due: [number, { run: () => void; at: number }] | null = null;
      for (const entry of timers) {
        if (entry[1].at <= end && (due === null || entry[1].at < due[1].at)) due = entry;
      }
      if (due === null) break;
      timers.delete(due[0]);
      state.now = Math.max(state.now, due[1].at);
      due[1].run();
      await settle();
    }
    state.now = end;
  };
  const send = (type: string, eventTarget?: unknown) => {
    const event = new Event(type);
    if (eventTarget !== undefined) Object.defineProperty(event, 'target', { value: eventTarget });
    windowTarget.dispatchEvent(event);
  };
  return {
    state,
    storage,
    reload,
    prepareReload,
    onNewBuild,
    dispose,
    advance,
    send,
    tick: async () => {
      for (const run of ticks) run();
      await settle();
    },
    hide: async () => {
      state.visible = false;
      target.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
    show: async () => {
      state.visible = true;
      target.dispatchEvent(new Event('visibilitychange'));
      await settle();
    },
    blur: async () => {
      state.focused = false;
      windowTarget.dispatchEvent(new Event('blur'));
      await advance(0);
    },
    focus: () => {
      state.focused = true;
      windowTarget.dispatchEvent(new Event('focus'));
    },
  };
}

const newBuild = async () => '/assets/index-NEW.js';

afterEach(() => {
  resetNewDeployPromptForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a new build reloads the page once nobody is using it', () => {
  test('typing: a focused page waits until three minutes pass with no input, and each input restarts the wait', async () => {
    expect(NEW_DEPLOY_QUIET_MS).toBe(180_000);
    const order: string[] = [];
    const tab = harness({ latest: newBuild });
    tab.prepareReload.mockImplementation(() => order.push('prepare'));
    tab.reload.mockImplementation(() => order.push('reload'));

    await tab.tick();
    expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW.js');
    let previous = 'page load';
    for (const type of ['keydown', 'pointerdown', 'wheel', 'touchstart', 'input', 'compositionstart']) {
      await tab.advance(NEW_DEPLOY_QUIET_MS - 1);
      expect(tab.reload, `three minutes after ${previous}`).not.toHaveBeenCalled();
      tab.send(type);
      previous = type;
    }
    await tab.advance(NEW_DEPLOY_QUIET_MS - 1);
    expect(tab.reload).not.toHaveBeenCalled();
    await tab.advance(1);
    expect(order).toEqual(['prepare', 'reload']);
    tab.dispose();
  });

  test('coming back to the window counts as use, so it does not reload under the returning user', async () => {
    const tab = harness({ latest: newBuild });
    await tab.tick();
    await tab.advance(170_000);
    tab.focus();
    await tab.advance(170_000);
    expect(tab.reload).not.toHaveBeenCalled();
    await tab.advance(10_000);
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('focus inside an embedded frame counts as input, since its keys never reach the page', async () => {
    const tab = harness({ latest: newBuild });
    tab.state.focusInFrame = true;
    await tab.tick();
    await tab.advance(NEW_DEPLOY_QUIET_MS * 3);
    expect(tab.reload).not.toHaveBeenCalled();
    tab.state.focusInFrame = false;
    await tab.advance(NEW_DEPLOY_QUIET_MS);
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('a hidden window is idle: a build found while hidden reloads at once', async () => {
    const tab = harness({ latest: newBuild, visible: false });
    await tab.tick();
    expect(tab.prepareReload).toHaveBeenCalledTimes(1);
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('an unfocused window is idle: leaving the window or hiding it reloads right away', async () => {
    const blurred = harness({ latest: newBuild });
    await blurred.tick();
    blurred.send('keydown');
    expect(blurred.reload).not.toHaveBeenCalled();
    await blurred.blur();
    expect(blurred.reload).toHaveBeenCalledTimes(1);
    blurred.dispose();
    resetNewDeployPromptForTest();

    const hidden = harness({ latest: newBuild });
    await hidden.tick();
    hidden.send('keydown');
    await hidden.hide();
    expect(hidden.reload).toHaveBeenCalledTimes(1);
    hidden.dispose();
  });

  test('unsent text outside a saved composer holds the reload until it is sent or cleared', async () => {
    const tab = harness({ latest: newBuild, focused: false });
    const answer = field({ tagName: 'TEXTAREA', value: 'half an answer' });
    tab.send('input', answer);
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();

    answer.value = '';
    tab.send('input', answer);
    await tab.tick();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('unsent text in a contenteditable editor or a text input holds the reload too', async () => {
    for (const typed of [
      field({ isContentEditable: true, textContent: 'draft in an editor' }),
      field({ tagName: 'INPUT', type: 'text', value: 'a new name' }),
    ]) {
      const tab = harness({ latest: newBuild, focused: false });
      tab.send('input', typed);
      await tab.tick();
      expect(tab.reload).not.toHaveBeenCalled();
      typed.isConnected = false;
      await tab.tick();
      expect(tab.reload).toHaveBeenCalledTimes(1);
      tab.dispose();
      resetNewDeployPromptForTest();
    }
  });

  test('a saved composer draft and a search query do not hold the reload', async () => {
    const tab = harness({ latest: newBuild, focused: false });
    tab.send(
      'input',
      field({ isContentEditable: true, textContent: 'saved draft' }, { reloadSafe: true }),
    );
    tab.send('input', field({ tagName: 'INPUT', type: 'text', value: 'model' }, { reloadSafe: true }));
    tab.send('input', field({ tagName: 'INPUT', type: 'checkbox', value: 'on' }));
    await tab.tick();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('an open dialog, Settings, menu, popover, search or lightbox holds the reload until it closes', async () => {
    const tab = harness({ latest: newBuild, visible: false });
    tab.state.openLayer = true;
    await tab.tick();
    await tab.advance(NEW_DEPLOY_QUIET_MS * 2);
    expect(tab.reload).not.toHaveBeenCalled();
    tab.state.openLayer = false;
    await tab.tick();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('work in flight holds the reload: an upload, a save, an open file picker, a drag', async () => {
    const tab = harness({ latest: newBuild, focused: false });

    const release = holdReload();
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    release();

    let mutating = 1;
    const listeners = new Set<() => void>();
    const stopMutationHold = holdReloadWhileMutating({
      isMutating: () => mutating,
      getMutationCache: () => ({
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    });
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    mutating = 0;
    for (const listener of listeners) listener();

    const picker = { tagName: 'INPUT', type: 'file' };
    tab.send('click', picker);
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    tab.send('cancel', picker);

    tab.send('dragstart');
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    tab.send('dragend');

    tab.send('dragover');
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    await tab.advance(1_000);

    await tab.tick();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    stopMutationHold();
    tab.dispose();
  });

  test('a file picker that closes without a choice stops holding once the window has focus again', async () => {
    const tab = harness({ latest: newBuild, focused: false });
    tab.send('click', { tagName: 'INPUT', type: 'file' });
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();
    tab.focus();
    await tab.blur();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
    resetNewDeployPromptForTest();

    const unnoticed = harness({ latest: newBuild, focused: false });
    unnoticed.send('click', { tagName: 'INPUT', type: 'file' });
    await unnoticed.tick();
    expect(unnoticed.reload).not.toHaveBeenCalled();
    unnoticed.send('pointerdown');
    await unnoticed.tick();
    expect(unnoticed.reload).toHaveBeenCalledTimes(1);
    unnoticed.dispose();
  });

  test('an attachment upload holds the reload until it settles', async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      ),
    );
    const tab = harness({ latest: newBuild, focused: false });
    const upload = attachFile({
      file: new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      scope: 'message',
    }).catch(() => null);
    await tab.tick();
    expect(tab.reload).not.toHaveBeenCalled();

    answer(new Response('grant refused', { status: 500 }));
    await upload;
    await tab.tick();
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });

  test('no loop: one automatic reload per new build, even when the version check flaps', async () => {
    const storage = memoryStorage();
    const first = harness({ latest: newBuild, visible: false, storage });
    await first.tick();
    expect(first.reload).toHaveBeenCalledTimes(1);
    first.dispose();
    resetNewDeployPromptForTest();

    let latest = '/assets/index-NEW.js';
    const flapped = harness({ latest: async () => latest, visible: false, storage });
    await flapped.tick();
    await flapped.hide();
    await flapped.tick();
    expect(flapped.reload).not.toHaveBeenCalled();
    expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW.js');

    latest = '/assets/index-NEWER.js';
    await flapped.tick();
    await flapped.tick();
    expect(flapped.reload).toHaveBeenCalledTimes(1);
    flapped.dispose();
    resetNewDeployPromptForTest();

    const backAgain = harness({
      latest: newBuild,
      visible: false,
      storage,
      currentEntry: '/assets/index-NEWER.js',
    });
    await backAgain.tick();
    await backAgain.tick();
    expect(backAgain.reload).not.toHaveBeenCalled();
    expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW.js');
    backAgain.dispose();
  });

  test('without session storage it never reloads by itself, and the button still shows', async () => {
    const tab = harness({ latest: newBuild, visible: false, storage: null });
    await tab.tick();
    await tab.advance(NEW_DEPLOY_QUIET_MS * 2);
    expect(tab.reload).not.toHaveBeenCalled();
    expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW.js');
    tab.dispose();
  });

  test('waking a hidden window without synchronous focus defers reload instead of reloading immediately', async () => {
    const tab = harness({ latest: newBuild, visible: false, focused: false });
    await tab.advance(NEW_DEPLOY_QUIET_MS * 2);
    await tab.show();
    expect(tab.reload).not.toHaveBeenCalled();

    tab.send('cairn:user-activity');
    await tab.advance(NEW_DEPLOY_QUIET_MS - 1_000);
    expect(tab.reload).not.toHaveBeenCalled();

    await tab.advance(1_000);
    expect(tab.reload).toHaveBeenCalledTimes(1);
    tab.dispose();
  });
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
    await tab.advance(NEW_DEPLOY_QUIET_MS * 2);
    expect(tab.onNewBuild).not.toHaveBeenCalled();
    expect(tab.reload).not.toHaveBeenCalled();
    expect(tab.prepareReload).not.toHaveBeenCalled();
    expect(newDeployPrompt.availableEntry()).toBeNull();
    tab.dispose();
  }
});

test('the button refreshes onto the newest build it has seen, preparing first', async () => {
  const order: string[] = [];
  let latestEntry = '/assets/index-NEW-1.js';
  const tab = harness({ latest: async () => latestEntry });
  tab.prepareReload.mockImplementation(() => order.push('prepare'));
  tab.reload.mockImplementation(() => order.push('reload'));

  await tab.tick();
  expect(newDeployPrompt.availableEntry()).toBe('/assets/index-NEW-1.js');

  latestEntry = '/assets/index-NEW-2.js';
  tab.send('keydown');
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
