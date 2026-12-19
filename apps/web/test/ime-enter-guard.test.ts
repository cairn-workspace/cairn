import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createCompositionGuard, isImeComposing, isImeKeyEvent } from '../src/lib/ime.js';

const WEB_SRC = resolve(import.meta.dirname, '..', 'src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('isImeKeyEvent', () => {
  test('treats isComposing, keyCode 229, which 229, and key Process as IME key events', () => {
    expect(isImeKeyEvent({ key: 'Enter', isComposing: true })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', keyCode: 229, isComposing: false })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', which: 229, isComposing: false })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, which: 229 } })).toBe(true);
    expect(isImeKeyEvent({ key: 'Process', isComposing: false })).toBe(true);
    expect(isImeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: false })).toBe(false);
    expect(isImeKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });
});

describe('createCompositionGuard', () => {
  test('Safari/WKWebView Bug #165004: compositionend -> input(false) -> keydown(Enter, 229) suppresses 1st Enter and allows 2nd Enter', () => {
    let now = 1000;
    const guard = createCompositionGuard(() => now);
    guard.onCompositionStart();
    guard.onInput(true);
    guard.onCompositionEnd();
    guard.onInput(false);
    now += 2;
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    now += 5;
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('Safari/WKWebView skew without keyCode 229 suppresses trailing Enter within 80ms and stays idempotent on same event', () => {
    let now = 2000;
    const guard = createCompositionGuard(() => now);
    guard.onCompositionStart();
    guard.onInput(true);
    guard.onCompositionEnd();
    guard.onInput(false);
    now += 4;
    const nativeEvent = { isComposing: false, keyCode: 13 };
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent })).toBe(true);
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent })).toBe(true);
    now += 10;
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('input(false) arriving before compositionend still suppresses trailing Enter', () => {
    let now = 3000;
    const guard = createCompositionGuard(() => now);
    guard.onCompositionStart();
    guard.onInput(false);
    guard.onCompositionEnd();
    now += 3;
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(true);
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('Chrome standard order: keydown(Enter, isComposing: true) -> compositionend lets immediate 2nd Enter pass at +0ms', () => {
    const now = 4000;
    const guard = createCompositionGuard(() => now);
    guard.onCompositionStart();
    guard.onInput(true);
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: true, keyCode: 229 } })).toBe(true);
    guard.onCompositionEnd();
    guard.onInput(false);
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('fast Space commit: onKeyUp or non-Enter keydown clears trailing guard so Enter at +20ms sends', () => {
    let now = 5000;
    const guardA = createCompositionGuard(() => now);
    guardA.onCompositionStart();
    guardA.onCompositionEnd();
    guardA.onKeyUp();
    now += 20;
    expect(guardA.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);

    const guardB = createCompositionGuard(() => now);
    guardB.onCompositionStart();
    guardB.onCompositionEnd();
    expect(guardB.isComposingKeyDown({ key: ' ', nativeEvent: { isComposing: false, keyCode: 32 } })).toBe(false);
    now += 20;
    expect(guardB.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('trailing Enter window expires after 80ms', () => {
    let now = 6000;
    const guard = createCompositionGuard(() => now);
    guard.onCompositionStart();
    guard.onCompositionEnd();
    now += 100;
    expect(guard.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  test('compositioncancel and blur reset composing without arming trailing Enter suppression', () => {
    const now = 7000;
    const guardA = createCompositionGuard(() => now);
    guardA.onCompositionStart();
    guardA.onCompositionCancel();
    expect(guardA.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);

    const guardB = createCompositionGuard(() => now);
    guardB.onCompositionStart();
    guardB.onBlur();
    expect(guardB.isComposingKeyDown({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });
});

describe('IME recurrence guard', () => {
  test('no React handler under apps/web/src reads nativeEvent.isComposing or nativeEvent.keyCode directly', () => {
    const allowed = new Set([
      'lib/ime.ts',
      'board/artifact/srcdoc.ts',
      'board/artifact/slide-deck.ts',
      'keymap/boot-search.ts',
    ]);
    const offenders: string[] = [];
    for (const file of collectTsFiles(WEB_SRC)) {
      const rel = file.slice(WEB_SRC.length + 1);
      if (allowed.has(rel)) continue;
      const content = readFileSync(file, 'utf8');
      if (/\.nativeEvent\s*\.\s*(?:isComposing|keyCode)\b/.test(content)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('all audited text input surfaces route keyboard composition checks through isImeComposing', () => {
    const audited = [
      'overlay/composer-wire.ts',
      'coordinator/composer-surface.tsx',
      'overlay/plain-editor.tsx',
      'coordinator/memory-edit-composer.tsx',
      'coordinator/selection-reply.tsx',
      'components/thread/thread-reply.tsx',
      'coordinator/question-card.tsx',
      'overlay/search-panel.tsx',
      'settings/settings-search.tsx',
      'pages/project-settings-page.tsx',
      'components/shell/sidebar-project.tsx',
      'pages/dir-browser.tsx',
      'components/model-browser.tsx',
      'components/providers/provider-detail-frame.tsx',
      'components/accounts/account-dialogs.tsx',
      'components/accounts/accounts-vendor-panel.tsx',
      'components/profile-card.tsx',
      'resources/provider-editors.tsx',
      'resources/host-change-dialog.tsx',
      'resources/upstream-model-picker.tsx',
      'resources/provider-model-list.tsx',
      'board/made-search.tsx',
      'board/browser-pane.tsx',
      'board/browser-live-view.tsx',
    ];
    for (const rel of audited) {
      const content = readFileSync(join(WEB_SRC, rel), 'utf8');
      expect(content, `${rel} must call isImeComposing`).toContain('isImeComposing(');
    }
  });
});

describe('isImeComposing in stubbed DOM environments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('survives when document supports addEventListener and window is globalThis without addEventListener', () => {
    const listeners = new Map<string, Set<(event: { type: string; target: EventTarget | null }) => void>>();
    const fakeDocument = {
      visibilityState: 'visible',
      addEventListener(type: string, fn: (event: { type: string; target: EventTarget | null }) => void) {
        let set = listeners.get(type);
        if (set === undefined) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      dispatch(type: string, target: EventTarget | null) {
        for (const fn of listeners.get(type) ?? []) {
          fn({ type, target });
        }
      },
    };
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('window', globalThis);

    const target = {} as EventTarget;
    expect(isImeComposing({ key: 'Enter', target })).toBe(false);

    fakeDocument.dispatch('compositionstart', target);
    expect(isImeComposing({ key: 'Enter', target })).toBe(true);

    fakeDocument.dispatch('compositionend', target);
    expect(isImeComposing({ key: 'Enter', target: {} as EventTarget })).toBe(false);

    const trailingTarget = {} as EventTarget;
    fakeDocument.dispatch('compositionstart', trailingTarget);
    fakeDocument.dispatch('compositionend', trailingTarget);
    expect(isImeComposing({ key: 'Enter', target: trailingTarget })).toBe(true);
    expect(isImeComposing({ key: 'Enter', target: trailingTarget })).toBe(false);
  });

  test('survives when neither document nor window implements addEventListener and Element is absent', () => {
    class StubNode {}
    vi.stubGlobal('document', { hidden: true });
    vi.stubGlobal('window', {});
    vi.stubGlobal('Node', StubNode);
    vi.stubGlobal('Element', undefined);

    const stubTarget = new StubNode() as unknown as EventTarget;
    expect(isImeComposing({ key: 'Enter', target: stubTarget })).toBe(false);
    expect(isImeComposing({ key: 'Enter', nativeEvent: { isComposing: true }, target: stubTarget })).toBe(true);
  });
});
