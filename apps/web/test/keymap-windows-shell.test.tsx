import { flushSync } from 'react-dom';
import { afterEach, expect, type Mock, test, vi } from 'vitest';
import { useKeyCommand } from '../src/keymap/keymap.js';
import { installDom, createHostRoot } from './mini-dom.js';

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CairnDesktop/windows';
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CairnDesktop/mac';

function comma(modifier: 'ctrlKey' | 'metaKey') {
  return {
    type: 'keydown',
    key: ',',
    code: 'Comma',
    ctrlKey: modifier === 'ctrlKey',
    metaKey: modifier === 'metaKey',
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 188,
    which: 188,
    defaultPrevented: false,
    target: null,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  vi.unstubAllGlobals();
});

test('the Windows app has no menu bar, so the page answers the keys a menu bar would carry; the Mac app leaves them to its menu', async () => {
  const { host } = installDom();
  const subscribe = vi.fn(() => () => {});
  Object.assign(window, { cairnDesktop: { menu: { subscribe } } });
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: WINDOWS_UA, platform: 'Win32' });
  const openSettings = vi.fn();
  function Probe() {
    useKeyCommand('settings.open', openSettings);
    return null;
  }
  const root = createHostRoot(host);
  flushSync(() => root.render(<Probe />));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const keydown = (window.addEventListener as Mock).mock.calls
    .filter(([type]) => type === 'keydown')
    .map(([, listener]) => listener as (event: ReturnType<typeof comma>) => void);
  expect(keydown.length).toBeGreaterThan(0);
  const press = (modifier: 'ctrlKey' | 'metaKey') => {
    const event = comma(modifier);
    for (const listener of keydown) listener(event);
    return event;
  };

  expect(press('ctrlKey').defaultPrevented).toBe(true);
  expect(openSettings).toHaveBeenCalledTimes(1);

  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: MAC_UA, platform: 'MacIntel' });
  expect(press('metaKey').defaultPrevented).toBe(false);
  expect(openSettings).toHaveBeenCalledTimes(1);
  flushSync(() => root.unmount());
});
