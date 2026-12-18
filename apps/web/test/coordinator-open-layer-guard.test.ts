import { afterEach, describe, expect, test, vi } from 'vitest';
import { KEYMAP } from '../src/keymap/bindings.js';

describe('coordinator.open (Mod+J) layer guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  test('KEYMAP declares both !editable and !layer guards on coordinator.open', () => {
    expect(KEYMAP['coordinator.open'].keys).toEqual(['Mod+J']);
    expect(KEYMAP['coordinator.open'].when).toContain('!editable');
    expect(KEYMAP['coordinator.open'].when).toContain('!layer');
  });

  test('Mod+J does not fire coordinator.open while a blocking modal/menu layer is visible', async () => {
    const listeners: Array<{
      type: string;
      fn: (event: unknown) => void;
      capture: boolean;
    }> = [];
    let layerVisible = false;

    class FakeHTMLElement {
      closest(): null {
        return null;
      }
    }

    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
    vi.stubGlobal('window', {
      addEventListener(type: string, fn: (event: unknown) => void, capture = false) {
        listeners.push({ type, fn, capture });
      },
      removeEventListener() {},
    });
    vi.stubGlobal('document', {
      fullscreenElement: null,
      querySelectorAll() {
        return layerVisible ? [{ checkVisibility: () => true }] : [];
      },
    });

    vi.doMock('react', () => ({
      useRef: <T,>(initial: T) => ({ current: initial }),
      useLayoutEffect: (effect: () => void | (() => void)) => {
        effect();
      },
    }));

    const { useKeyCommand } = await import('../src/keymap/keymap.js');
    const handler = vi.fn();
    useKeyCommand('coordinator.open', handler, true);

    const dispatchModJ = () => {
      let prevented = false;
      const event = {
        key: 'j',
        code: 'KeyJ',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        keyCode: 74,
        defaultPrevented: false,
        target: new FakeHTMLElement(),
        preventDefault() {
          prevented = true;
          this.defaultPrevented = true;
        },
      };
      for (const l of listeners.filter((item) => item.type === 'keydown' && item.capture)) {
        l.fn(event);
      }
      for (const l of listeners.filter((item) => item.type === 'keydown' && !item.capture)) {
        l.fn(event);
      }
      return prevented;
    };

    layerVisible = true;
    const preventedWithLayer = dispatchModJ();
    expect(handler).not.toHaveBeenCalled();
    expect(preventedWithLayer).toBe(false);

    layerVisible = false;
    const preventedWithoutLayer = dispatchModJ();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(preventedWithoutLayer).toBe(true);
  });
});
