import { describe, expect, it } from 'vitest';

import {
  claimSelectionHintShow,
  createSelectionTracker,
  HINT_MAX_SHOWN,
  HINT_MAX_USES,
  HINT_STORAGE_KEY,
  readSelectionHintState,
  recordSelectionShortcutUse,
  SETTLE_MS,
  type SelectionHintStorage,
  type SelectionInputMode,
  shouldShowSelectionHint,
  writeSelectionHintState,
} from '../src/chief/selection-reply-model.js';
import { chordLabel, chordMatches } from '../src/keymap/bindings.js';

function memoryStorage(initial: Record<string, string> = {}): SelectionHintStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function harness(initialMode: SelectionInputMode = 'keyboard') {
  const quote = { text: 'quoted passage' };
  let readTarget: typeof quote | null = quote;
  let target: typeof quote | null = null;
  let lastMode: SelectionInputMode = initialMode;
  let now = 0;
  let nextTimer = 1;
  const pending = new Map<number, { callback: () => void; at: number }>();
  const tracker = createSelectionTracker({
    targetOf: () => readTarget,
    setTarget: (next, mode) => {
      target = next;
      lastMode = mode;
    },
    initialMode,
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
    mode: () => lastMode,
    clearDocumentSelection: () => {
      readTarget = null;
    },
  };
}

describe('createSelectionTracker', () => {
  it('resolves immediately on mouse release and clears while dragging', () => {
    const h = harness();
    h.tracker.pointerDown('mouse', false);
    expect(h.current()).toBeNull();
    h.tracker.selectionChange(false);
    h.advance(SETTLE_MS);
    expect(h.current()).toBeNull();
    h.tracker.pointerUp('mouse');
    expect(h.current()).toBe(h.quote);
    expect(h.mode()).toBe('keyboard');
  });

  it('clears the target when a pending settle read sees a collapsed selection', () => {
    const h = harness();
    h.tracker.pointerDown('mouse', false);
    h.tracker.pointerUp('mouse');
    expect(h.current()).toBe(h.quote);

    h.tracker.selectionChange(false);
    h.clearDocumentSelection();
    h.advance(SETTLE_MS);

    expect(h.current()).toBeNull();
  });

  it('switches to touch mode on touch pointer and keeps the target when tapping the floating button', () => {
    const h = harness('keyboard');
    h.tracker.pointerDown('touch', false);
    h.tracker.selectionChange(false);
    h.advance(SETTLE_MS);
    expect(h.current()).toBe(h.quote);
    expect(h.mode()).toBe('touch');

    h.tracker.pointerDown('touch', true);
    expect(h.current()).toBe(h.quote);
    expect(h.mode()).toBe('touch');
  });

  it('uses initialMode when selection happens without a prior pointer event', () => {
    const h = harness('touch');
    h.tracker.selectionChange(false);
    h.advance(SETTLE_MS);
    expect(h.current()).toBe(h.quote);
    expect(h.mode()).toBe('touch');
  });
});

describe('selection hint learning state', () => {
  it('shows up to three times and stops on the fourth', () => {
    const storage = memoryStorage();
    expect(HINT_MAX_SHOWN).toBe(3);
    expect(claimSelectionHintShow(storage)).toBe(true);
    expect(claimSelectionHintShow(storage)).toBe(true);
    expect(claimSelectionHintShow(storage)).toBe(true);
    expect(claimSelectionHintShow(storage)).toBe(false);
    expect(readSelectionHintState(storage)).toEqual({ shown: 3, used: 0 });
    expect(shouldShowSelectionHint(readSelectionHintState(storage))).toBe(false);
  });

  it('stops showing after two successful keyboard shortcut uses even before three views', () => {
    const storage = memoryStorage();
    expect(HINT_MAX_USES).toBe(2);
    expect(claimSelectionHintShow(storage)).toBe(true);
    recordSelectionShortcutUse(storage);
    expect(claimSelectionHintShow(storage)).toBe(true);
    recordSelectionShortcutUse(storage);
    expect(claimSelectionHintShow(storage)).toBe(false);
    expect(readSelectionHintState(storage)).toEqual({ shown: 2, used: 2 });
  });

  it('stops showing after two shortcut uses even if the hint was never shown', () => {
    const storage = memoryStorage();
    recordSelectionShortcutUse(storage);
    recordSelectionShortcutUse(storage);
    expect(claimSelectionHintShow(storage)).toBe(false);
    expect(readSelectionHintState(storage)).toEqual({ shown: 0, used: 2 });
  });

  it('recovers cleanly from missing, malformed, or throwing storage', () => {
    expect(readSelectionHintState(null)).toEqual({ shown: 0, used: 0 });
    expect(readSelectionHintState(memoryStorage({ [HINT_STORAGE_KEY]: 'not-json' }))).toEqual({
      shown: 0,
      used: 0,
    });
    expect(
      readSelectionHintState(memoryStorage({ [HINT_STORAGE_KEY]: '{"shown":-1,"used":1.5}' })),
    ).toEqual({ shown: 0, used: 0 });

    const broken: SelectionHintStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(claimSelectionHintShow(broken)).toBe(true);
    expect(() => writeSelectionHintState(broken, { shown: 1, used: 1 })).not.toThrow();
  });
});

describe('selection key chords', () => {
  const base = {
    key: 'Enter',
    code: 'Enter',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };

  it('matches Enter without modifiers and rejects Shift+Enter or Meta+Enter', () => {
    expect(chordMatches('Enter', base, true)).toBe(true);
    expect(chordMatches('Enter', { ...base, shiftKey: true }, true)).toBe(false);
    expect(chordMatches('Enter', { ...base, metaKey: true }, true)).toBe(false);
    expect(chordMatches('Enter', { ...base, ctrlKey: true }, true)).toBe(false);
  });

  it('matches Mod+Enter and Ctrl+Enter across Apple and non-Apple platforms', () => {
    expect(chordMatches('Mod+Enter', { ...base, metaKey: true }, true)).toBe(true);
    expect(chordMatches('Ctrl+Enter', { ...base, ctrlKey: true }, true)).toBe(true);
    expect(chordMatches('Mod+Enter', { ...base, ctrlKey: true }, false)).toBe(true);
    expect(chordMatches('Mod+Enter', { ...base, metaKey: true, shiftKey: true }, true)).toBe(false);
    expect(chordMatches('Ctrl+Enter', { ...base, ctrlKey: true, shiftKey: true }, true)).toBe(
      false,
    );
  });

  it('formats Enter labels with ↵', () => {
    expect(chordLabel('Enter', true)).toBe('↵');
    expect(chordLabel('Enter', false)).toBe('↵');
    expect(chordLabel('Mod+Enter', true)).toBe('⌘↵');
    expect(chordLabel('Mod+Enter', false)).toBe('Ctrl+↵');
  });
});
