import { expect, test } from "nsh/test";
import {
  dispatchPrimaryModShortcut,
  dispatchWindowKey,
  normalizePrimaryModPunctuationKey,
  isOptionVisuallyHighlighted,
  markActiveShortcutTarget,
  pasteClipboardToTarget,
  pasteToActiveShortcutTarget,
  registerShortcutTarget,
  resetPasteDedupeForTest,
  resetShortcutTargets,
  resolveActiveShortcutTarget,
  type WindowKeyDeps,
  type WindowQuestionControls,
  type WindowShortcutTarget,
} from "../../src/lib/window-shortcuts";

const M = { shift: false, control: false, alt: false, platform: false, altGraph: false };
const ev = (key: string, extra: Partial<{ modifiers: typeof M; isComposing: boolean; defaultPrevented: boolean }> = {}) => ({
  key,
  modifiers: M,
  isComposing: false,
  defaultPrevented: false,
  ...extra,
});

const makeDeps = (overrides: Partial<WindowKeyDeps> = {}) => {
  const calls: string[] = [];
  const deps: WindowKeyDeps = {
    platformOs: "macos",
    overlayOpen: false,
    otherInputFocused: false,
    hasTextSelection: false,
    clearTextSelection: () => calls.push("clear-selection"),
    composerFocused: false,
    focusComposer: () => calls.push("focus"),
    appendText: (text) => calls.push(`append:${text}`),
    pasteToComposer: () => calls.push("paste"),
    activeQuestion: null,
    ...overrides,
  };
  return { deps, calls };
};

const makeQ = (calls: string[], overrides: Partial<WindowQuestionControls> = {}): WindowQuestionControls => ({
  busy: false,
  typing: false,
  canDismiss: true,
  canSubmit: true,
  optionCount: 3,
  answer: () => calls.push("q:answer"),
  dismiss: () => calls.push("q:dismiss"),
  move: (by) => calls.push(`q:move:${by}`),
  pick: (idx) => calls.push(`q:pick:${idx}`),
  ...overrides,
});

test("protects other focused inputs and overlays from shortcut hijacking", () => {
  for (const flag of [{ overlayOpen: true }, { otherInputFocused: true }]) {
    const calls: string[] = [];
    const { deps } = makeDeps({ ...flag, activeQuestion: makeQ(calls) });
    for (const e of [ev("Enter"), ev("1"), ev("Escape"), ev("v", { modifiers: { ...M, platform: true } })]) {
      expect(dispatchWindowKey(e, deps)).toBe("ignored");
    }
    expect(calls).toEqual([]);
  }
});

test("ignores Enter, Escape, and 1-9 during IME composition", () => {
  const calls: string[] = [];
  const { deps } = makeDeps({ activeQuestion: makeQ(calls) });
  for (const key of ["Enter", "Escape", "1", "2"]) {
    expect(dispatchWindowKey(ev(key, { isComposing: true }), deps)).toBe("ignored");
  }
  expect(calls).toEqual([]);
});

test("Shift+Enter is ignored while unmodified Enter submits active question", () => {
  const calls: string[] = [];
  const { deps } = makeDeps({ activeQuestion: makeQ(calls) });
  expect(dispatchWindowKey(ev("Enter", { modifiers: { ...M, shift: true } }), deps)).toBe("ignored");
  expect(dispatchWindowKey(ev("Enter"), deps)).toBe("question-answered");
  expect(calls).toEqual(["q:answer"]);
});

test("busy and empty required question guards block Enter", () => {
  const calls: string[] = [];
  expect(dispatchWindowKey(ev("Enter"), makeDeps({ activeQuestion: makeQ(calls, { busy: true }) }).deps)).toBe("ignored");
  expect(dispatchWindowKey(ev("Enter"), makeDeps({ activeQuestion: makeQ(calls, { canSubmit: false }) }).deps)).toBe("ignored");
  expect(calls).toEqual([]);
});

test("unfocused 1-9 picks option within bounds and ignores out-of-range digits", () => {
  const calls: string[] = [];
  const { deps } = makeDeps({ activeQuestion: makeQ(calls, { optionCount: 2 }) });
  expect(dispatchWindowKey(ev("2"), deps)).toBe("question-picked");
  expect(dispatchWindowKey(ev("5"), deps)).toBe("ignored");
  expect(calls).toEqual(["q:pick:1"]);
});

test("text selection preserves Cmd+C, clears selection on Escape before focusing, and supports Cmd/Ctrl+V cross-platform", () => {
  const { deps: macSel, calls: macCalls } = makeDeps({ platformOs: "macos", hasTextSelection: true });
  expect(dispatchWindowKey(ev("c", { modifiers: { ...M, platform: true } }), macSel)).toBe("ignored");
  expect(dispatchWindowKey(ev("Escape"), macSel)).toBe("cleared-selection");
  expect(dispatchWindowKey(ev("v", { modifiers: { ...M, platform: true } }), macSel)).toBe("pasted-to-composer");
  expect(macCalls).toEqual(["clear-selection", "paste"]);

  const { deps: linuxDeps, calls: linuxCalls } = makeDeps({ platformOs: "linux" });
  expect(dispatchWindowKey(ev("v", { modifiers: { ...M, control: true } }), linuxDeps)).toBe("pasted-to-composer");
  expect(dispatchWindowKey(ev("v", { modifiers: { ...M, platform: true } }), linuxDeps)).toBe("ignored");
  expect(linuxCalls).toEqual(["paste"]);
});

test("pane routing prefers focused composer, then last interacted pane over untouched task question or registration order", () => {
  resetShortcutTargets();
  resetPasteDedupeForTest();
  const mk = (id: string, kind: "conversation" | "task-thread" | "side-chat", hasQ = false): WindowShortcutTarget => ({
    id, kind, isOverlayOpen: () => false, hasTextSelection: () => false, isComposerFocused: () => false,
    focusComposer: () => {}, appendText: () => {}, activeQuestion: () => (hasQ ? makeQ([]) : null),
  });
  const uSide = registerShortcutTarget(mk("side-chat:main", "side-chat", false));
  const u1 = registerShortcutTarget(mk("conversation", "conversation", false));
  const u2 = registerShortcutTarget(mk("task-thread:t1", "task-thread", false));
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");
  markActiveShortcutTarget("task-thread:t1");
  expect(resolveActiveShortcutTarget()?.id).toBe("task-thread:t1");
  markActiveShortcutTarget("conversation");
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");
  const u3 = registerShortcutTarget(mk("task-thread:t2", "task-thread", true));
  // User explicitly interacted with parent conversation -> untouched task question must not hijack paste!
  expect(resolveActiveShortcutTarget()?.id).toBe("conversation");
  markActiveShortcutTarget("task-thread:t2");
  expect(resolveActiveShortcutTarget()?.id).toBe("task-thread:t2");
  u3(); u2(); u1(); uSide();
});

test("pasteToActiveShortcutTarget deduplicates simultaneous Cmd+V dispatches and routes back to parent conversation", async () => {
  resetShortcutTargets();
  resetPasteDedupeForTest();
  const pasted: string[] = [];
  const uMain = registerShortcutTarget({
    id: "conversation",
    kind: "conversation",
    isOverlayOpen: () => false,
    hasTextSelection: () => false,
    isComposerFocused: () => false,
    focusComposer: () => pasted.push("focus:main"),
    appendText: (t) => pasted.push(`append:main:${t}`),
    activeQuestion: () => null,
  });
  const uSide = registerShortcutTarget({
    id: "side-chat:main",
    kind: "side-chat",
    isOverlayOpen: () => false,
    hasTextSelection: () => false,
    isComposerFocused: () => false,
    focusComposer: () => pasted.push("focus:side"),
    appendText: (t) => pasted.push(`append:side:${t}`),
    activeQuestion: () => null,
  });
  markActiveShortcutTarget("conversation");
  const reader = { readText: async () => "copied-text", readImage: async () => null };
  await Promise.all([pasteToActiveShortcutTarget(reader), pasteToActiveShortcutTarget(reader)]);
  expect(pasted).toEqual(["focus:main", "append:main:copied-text"]);
  uSide(); uMain();
});

test("pasteClipboardToTarget routes image payloads to pasteFiles and text payloads to appendText", async () => {
  const events: string[] = [];
  const target = {
    focusComposer: () => events.push("focus"),
    appendText: (t: string) => events.push(`text:${t}`),
    pasteFiles: (p: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) => {
      events.push(`file:${p.files[0]?.mime}:${p.files[0]?.data.byteLength}`);
    },
  };
  expect(await pasteClipboardToTarget(target, { readImage: async () => null, readText: async () => "hello" })).toBe("text");
  expect(await pasteClipboardToTarget(target, { readImage: async () => ({ mime: "image/png", data: new Uint8Array([1, 2, 3, 4]) }), readText: async () => "" })).toBe("files");
  expect(await pasteClipboardToTarget(target, { readImage: async () => ({ url: "data:image/png;base64,AQIDBA==" }), readText: async () => "" })).toBe("files");
  expect(events).toEqual(["focus", "text:hello", "focus", "file:image/png:4", "focus", "file:image/png:4"]);
});

test("isOptionVisuallyHighlighted suppresses option highlight when typing or composer is focused", () => {
  expect(isOptionVisuallyHighlighted({ multiSelect: false, typing: false, composerFocused: false, highlightedIndex: 0, optionIndex: 0 })).toBe(true);
  expect(isOptionVisuallyHighlighted({ multiSelect: false, typing: true, composerFocused: false, highlightedIndex: 0, optionIndex: 0 })).toBe(false);
  expect(isOptionVisuallyHighlighted({ multiSelect: false, typing: false, composerFocused: true, highlightedIndex: 0, optionIndex: 0 })).toBe(false);
  expect(isOptionVisuallyHighlighted({ multiSelect: true, typing: true, composerFocused: true, highlightedIndex: 0, optionIndex: 0 })).toBe(true);
});

test("dispatchPrimaryModShortcut handles Windows Ctrl+, and Chinese-IME punctuation fallbacks without double-firing", () => {
  expect(normalizePrimaryModPunctuationKey(",")).toBe(",");
  expect(normalizePrimaryModPunctuationKey("，")).toBe(",");
  expect(normalizePrimaryModPunctuationKey("Comma")).toBe(",");
  expect(normalizePrimaryModPunctuationKey("。")).toBe(".");
  expect(normalizePrimaryModPunctuationKey("？")).toBe("/");
  expect(normalizePrimaryModPunctuationKey("、")).toBe("\\");
  expect(normalizePrimaryModPunctuationKey("【")).toBe("[");
  expect(normalizePrimaryModPunctuationKey("】")).toBe("]");
  expect(normalizePrimaryModPunctuationKey("k")).toBeNull();

  const fired: string[] = [];
  const bindings: Record<string, () => void> = {
    "mod+,": () => fired.push("settings"),
    "mod+.": () => fired.push("rightPanel"),
    "mod+shift+.": () => fired.push("rightExpand"),
    "mod+/": () => fired.push("help"),
    "mod+\\": () => fired.push("sidebar"),
    "mod+[": () => fired.push("back"),
    "mod+]": () => fired.push("forward"),
  };
  const mods = (overrides: Partial<{ control: boolean; alt: boolean; shift: boolean; platform: boolean; altGraph: boolean }> = {}) => ({
    control: false,
    alt: false,
    shift: false,
    platform: false,
    altGraph: false,
    ...overrides,
  });

  let prevented = 0;
  const preventDefault = () => {
    prevented += 1;
  };

  expect(dispatchPrimaryModShortcut({ key: ",", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "，", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "。", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: ".", modifiers: mods({ control: true, shift: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "？", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "、", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "【", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(dispatchPrimaryModShortcut({ key: "】", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(true);
  expect(fired).toEqual(["settings", "settings", "rightPanel", "rightExpand", "help", "sidebar", "back", "forward"]);
  expect(prevented).toBe(8);

  expect(dispatchPrimaryModShortcut({ key: ",", modifiers: mods({ control: true }), defaultPrevented: true, preventDefault }, "windows", bindings)).toBe(false);
  expect(dispatchPrimaryModShortcut({ key: ",", modifiers: mods({ control: true }), defaultPrevented: false, preventDefault }, "macos", bindings)).toBe(false);
  expect(dispatchPrimaryModShortcut({ key: ",", modifiers: mods({ control: true, alt: true }), defaultPrevented: false, preventDefault }, "windows", bindings)).toBe(false);
  expect(fired).toHaveLength(8);
});
