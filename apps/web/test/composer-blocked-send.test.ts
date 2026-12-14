import type { KeyboardEvent } from 'react';
import { expect, test, vi } from 'vitest';
import { useComposerWire } from '../src/overlay/composer-wire.js';

const hooks = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
  run<T>(fn: () => T): T {
    this.active = true;
    this.cursor = 0;
    try {
      return fn();
    } finally {
      this.active = false;
    }
  },
}));

vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useId: () => 'blocked-id',
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => {
    if (!hooks.active) return { current: initial };
    const idx = hooks.cursor++;
    if (!(idx in hooks.slots)) hooks.slots[idx] = { current: initial };
    return hooks.slots[idx];
  },
  useState: (initial: unknown) => {
    if (!hooks.active) return [initial, vi.fn()];
    const idx = hooks.cursor++;
    if (!(idx in hooks.slots)) {
      hooks.slots[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    }
    const set = (next: unknown) => {
      hooks.slots[idx] =
        typeof next === 'function' ? (next as (prev: unknown) => unknown)(hooks.slots[idx]) : next;
    };
    return [hooks.slots[idx], set];
  },
}));
vi.mock('../src/i18n/provider.js', () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

function enterKey(): KeyboardEvent<HTMLDivElement> {
  return Object.assign(Object.create(null), {
    key: 'Enter',
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    repeat: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
}

test('a read-only composer with a blocked-send callback reports submit attempts without clearing any pre-filled draft', () => {
  const onSend = vi.fn();
  const onDraftChange = vi.fn();
  const wire = hooks.run(() =>
    useComposerWire({
      editable: false,
      draft: '保留草稿',
      onDraftChange,
      onSend,
    }),
  );

  wire.send();
  wire.handleKeyDown(enterKey());

  expect(onSend).toHaveBeenCalledTimes(2);
  expect(onDraftChange).not.toHaveBeenCalled();
});
