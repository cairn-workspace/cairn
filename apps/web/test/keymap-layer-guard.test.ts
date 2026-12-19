import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KEYMAP } from '../src/keymap/bindings.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
  vi.resetModules();
});

function createKeyEvent(init: { key: string; code: string; target?: EventTarget | null }) {
  let defaultPrevented = false;
  return {
    type: 'keydown',
    key: init.key,
    code: init.code,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    target: init.target ?? null,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
  } as unknown as KeyboardEvent;
}

describe('keymap layer guards', () => {
  it('declares !layer on selection.reply, selection.dismiss, and tasks.clearPicks', () => {
    expect(KEYMAP['selection.reply'].when).toEqual(['!editable', '!layer']);
    expect(KEYMAP['selection.dismiss'].when).toEqual(['!editable', '!layer']);
    expect(KEYMAP['tasks.clearPicks'].when).toContain('!layer');
  });

  it('blocks selection.reply, selection.dismiss, and tasks.clearPicks while a blocking layer is open', async () => {
    const dom = installPresenceDom();
    const captureListeners = new Set<(event: KeyboardEvent) => void>();
    const bubbleListeners = new Set<(event: KeyboardEvent) => void>();
    let blockingLayerVisible = true;

    const win = dom.win as Record<string, unknown>;
    win.addEventListener = (
      type: string,
      listener: (event: KeyboardEvent) => void,
      capture?: boolean,
    ) => {
      if (type !== 'keydown') return;
      (capture ? captureListeners : bubbleListeners).add(listener);
    };
    win.removeEventListener = (
      type: string,
      listener: (event: KeyboardEvent) => void,
      capture?: boolean,
    ) => {
      if (type !== 'keydown') return;
      (capture ? captureListeners : bubbleListeners).delete(listener);
    };

    const doc = dom.doc as Record<string, unknown>;
    doc.fullscreenElement = null;
    doc.querySelectorAll = () =>
      blockingLayerVisible ? [{ checkVisibility: () => true }] : [];

    vi.stubGlobal('navigator', { platform: 'Linux' });

    const { useKeyCommand } = await import('../src/keymap/keymap.js');

    const onReply = vi.fn();
    const onDismiss = vi.fn();
    const onClearPicks = vi.fn();

    function Probe(props: { showSelection: boolean; showPicks: boolean }) {
      useKeyCommand('selection.reply', onReply, props.showSelection);
      useKeyCommand('selection.dismiss', onDismiss, props.showSelection);
      useKeyCommand('tasks.clearPicks', onClearPicks, props.showPicks);
      return null;
    }

    const fireKey = (key: string, code: string) => {
      const event = createKeyEvent({ key, code });
      for (const listener of captureListeners) listener(event);
      for (const listener of bubbleListeners) listener(event);
      return event;
    };

    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(createElement(Probe, { showSelection: true, showPicks: false }));
    });

    const rBlocked = fireKey('r', 'KeyR');
    const escBlocked = fireKey('Escape', 'Escape');
    expect(onReply).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(rBlocked.defaultPrevented).toBe(false);
    expect(escBlocked.defaultPrevented).toBe(false);

    blockingLayerVisible = false;
    const rAllowed = fireKey('r', 'KeyR');
    const escAllowed = fireKey('Escape', 'Escape');
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(rAllowed.defaultPrevented).toBe(true);
    expect(escAllowed.defaultPrevented).toBe(true);

    await act(async () => {
      root.render(createElement(Probe, { showSelection: false, showPicks: true }));
    });

    blockingLayerVisible = true;
    const picksBlocked = fireKey('Escape', 'Escape');
    expect(onClearPicks).not.toHaveBeenCalled();
    expect(picksBlocked.defaultPrevented).toBe(false);

    blockingLayerVisible = false;
    const picksAllowed = fireKey('Escape', 'Escape');
    expect(onClearPicks).toHaveBeenCalledTimes(1);
    expect(picksAllowed.defaultPrevented).toBe(true);
  });
});
