import { expect, it } from 'vitest';

import { createSelectionTracker, SETTLE_MS } from '../src/chief/selection-reply-model.js';

function harness() {
  const quote = { text: 'quoted passage' };
  let readTarget: typeof quote | null = quote;
  let target: typeof quote | null = null;
  let targetTouch: boolean | undefined;
  let floatingFocus = false;
  let now = 0;
  let nextTimer = 1;
  const pending = new Map<number, { callback: () => void; at: number }>();
  const tracker = createSelectionTracker({
    targetOf: () => readTarget,
    setTarget: (next, isTouch) => {
      target = next;
      targetTouch = isTouch;
    },
    floatingHasFocus: () => floatingFocus,
    timers: {
      setTimeout: (callback, ms) => {
        const id = nextTimer;
        nextTimer += 1;
        pending.set(id, { callback, at: now + ms });
        return id;
      },
      clearTimeout: (id) => {
        pending.delete(id);
      },
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, entry] of [...pending.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (entry.at > now) continue;
      pending.delete(id);
      entry.callback();
    }
  };
  return {
    tracker,
    advance,
    quote,
    current: () => target,
    isTouch: () => targetTouch,
    focusFloating: () => {
      floatingFocus = true;
      readTarget = null;
    },
    blurFloating: () => {
      floatingFocus = false;
    },
    clearDocumentSelection: () => {
      readTarget = null;
    },
  };
}

it('keeps the quote target when the floating box takes focus before a pending settle read', () => {
  const h = harness();
  h.tracker.pointerDown('mouse', false);
  h.tracker.pointerUp('mouse');
  expect(h.current()).toBe(h.quote);

  h.tracker.selectionChange(false);
  h.focusFloating();
  h.advance(SETTLE_MS);

  expect(h.current()).toBe(h.quote);
});

it('still clears the target when a pending settle read sees a collapsed selection outside the box', () => {
  const h = harness();
  h.tracker.pointerDown('mouse', false);
  h.tracker.pointerUp('mouse');
  expect(h.current()).toBe(h.quote);

  h.tracker.selectionChange(false);
  h.clearDocumentSelection();
  h.advance(SETTLE_MS);

  expect(h.current()).toBeNull();
});

it('ignores selection collapse events after focus enters the floating box', () => {
  const h = harness();
  h.tracker.pointerDown('mouse', false);
  h.tracker.pointerUp('mouse');
  expect(h.current()).toBe(h.quote);

  h.focusFloating();
  h.tracker.selectionChange(true);

  expect(h.current()).toBe(h.quote);
  h.blurFloating();
  h.tracker.selectionChange(true);
  expect(h.current()).toBeNull();
});

it('reports desktop mouse selection as non-touch and touch selection as touch', () => {
  const h = harness();
  h.tracker.pointerDown('mouse', false);
  h.tracker.pointerUp('mouse');
  expect(h.current()).toBe(h.quote);
  expect(h.isTouch()).toBe(false);

  h.tracker.pointerDown('touch', false);
  h.tracker.selectionChange(false);
  h.advance(SETTLE_MS);
  expect(h.current()).toBe(h.quote);
  expect(h.isTouch()).toBe(true);
});
