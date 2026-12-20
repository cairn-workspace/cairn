import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = resolve(HERE, '..', 'src-tauri', 'src', 'bridge.js');
const BRIDGE_SRC = readFileSync(BRIDGE_PATH, 'utf8');

function mountBridge({ initialFullScreen = false } = {}) {
  let fullscreen = initialFullScreen;
  const tauriListeners = new Map();
  const unlistenCalls = [];
  const windowListeners = new Map();

  const win = {
    location: { protocol: 'http:', origin: 'http://127.0.0.1:4173' },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchWindowEvent(type) {
      for (const fn of windowListeners.get(type) ?? []) fn();
    },
    __TAURI__: {
      core: {
        invoke: async () => null,
      },
      event: {
        listen(name, handler) {
          if (!tauriListeners.has(name)) tauriListeners.set(name, new Set());
          tauriListeners.get(name).add(handler);
          return Promise.resolve(() => {
            unlistenCalls.push(name);
            tauriListeners.get(name)?.delete(handler);
          });
        },
      },
      window: {
        getCurrentWindow() {
          return {
            isFullscreen: async () => fullscreen,
          };
        },
      },
    },
  };
  win.window = win;

  const ctx = vm.createContext({
    window: win,
    console,
    Promise,
    Set,
    Map,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(BRIDGE_SRC, ctx);

  return {
    shell: win.cairnDesktop.shell,
    tauriListeners,
    unlistenCalls,
    windowListeners,
    setFullscreen(next) {
      fullscreen = next;
    },
    emitTauri(name, payload) {
      for (const fn of tauriListeners.get(name) ?? []) fn({ payload });
    },
    dispatchResize() {
      win.dispatchWindowEvent('resize');
    },
  };
}

test('onFullScreenChange subscribes to cairn:fullscreen, deduplicates resize updates, and cleans up', async () => {
  const env = mountBridge({ initialFullScreen: false });
  assert.equal(await env.shell.isFullScreen(), false);

  const updates = [];
  const unsubscribe = env.shell.onFullScreenChange((next) => updates.push(next));

  assert.equal(env.tauriListeners.get('cairn:fullscreen')?.size ?? 0, 1);

  env.setFullscreen(true);
  env.emitTauri('cairn:fullscreen', true);
  env.dispatchResize();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(updates, [true]);

  env.setFullscreen(false);
  env.dispatchResize();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(updates, [true, false]);

  unsubscribe();
  assert.equal(env.tauriListeners.get('cairn:fullscreen')?.size ?? 0, 0);
  assert.equal(env.windowListeners.get('resize')?.size ?? 0, 0);

  env.emitTauri('cairn:fullscreen', true);
  assert.deepEqual(updates, [true, false]);
});

test('onFullScreenChange cleans up even if unsubscribed before listen promise resolves', async () => {
  const env = mountBridge({ initialFullScreen: false });
  const updates = [];
  const unsubscribe = env.shell.onFullScreenChange((next) => updates.push(next));
  unsubscribe();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(env.tauriListeners.get('cairn:fullscreen')?.size ?? 0, 0);
  assert.equal(env.unlistenCalls.includes('cairn:fullscreen'), true);
  env.emitTauri('cairn:fullscreen', true);
  assert.deepEqual(updates, []);
});
