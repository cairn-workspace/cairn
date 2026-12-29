import { expect, test } from "nsh/test";
import { handleTypeToFocus } from "../../src/lib/type-to-focus";

const baseMods = { control: false, alt: false, shift: false, platform: false, altGraph: false };

function makeDeps(overrides: Partial<{ overlayOpen: boolean; hasTextSelection: boolean; composerFocused: boolean }> = {}) {
  let focused = 0;
  const appended: string[] = [];
  return {
    deps: {
      overlayOpen: overrides.overlayOpen ?? false,
      hasTextSelection: overrides.hasTextSelection ?? false,
      composerFocused: overrides.composerFocused ?? false,
      focusComposer: () => {
        focused += 1;
      },
      appendText: (text: string) => {
        appended.push(text);
      },
    },
    focused: () => focused,
    appended: () => appended,
  };
}

test("handleTypeToFocus focuses and appends unmodified printable character", () => {
  const ctx = makeDeps();
  const out = handleTypeToFocus({ key: "a", modifiers: baseMods, isComposing: false, defaultPrevented: false }, ctx.deps);
  expect(out).toBe("focused-typed");
  expect(ctx.focused()).toBe(1);
  expect(ctx.appended()).toEqual(["a"]);
});

test("handleTypeToFocus focuses without injecting text during IME composition", () => {
  const ctx1 = makeDeps();
  expect(handleTypeToFocus({ key: "n", modifiers: baseMods, isComposing: true, defaultPrevented: false }, ctx1.deps)).toBe("focused-ime");
  expect(ctx1.focused()).toBe(1);
  expect(ctx1.appended()).toEqual([]);

  const ctx2 = makeDeps();
  expect(handleTypeToFocus({ key: "Process", modifiers: baseMods, isComposing: false, defaultPrevented: false }, ctx2.deps)).toBe("focused-ime");
  expect(ctx2.focused()).toBe(1);
  expect(ctx2.appended()).toEqual([]);
});

test("handleTypeToFocus ignores shortcuts, overlays, selections, focused composer, and non-printable keys", () => {
  const cases = [
    { event: { key: "k", modifiers: { ...baseMods, platform: true }, isComposing: false, defaultPrevented: false } },
    { event: { key: "c", modifiers: { ...baseMods, control: true }, isComposing: false, defaultPrevented: false } },
    { event: { key: "x", modifiers: { ...baseMods, alt: true }, isComposing: false, defaultPrevented: false } },
    { event: { key: "a", modifiers: baseMods, isComposing: false, defaultPrevented: true } },
    { event: { key: "Enter", modifiers: baseMods, isComposing: false, defaultPrevented: false } },
    { event: { key: "Escape", modifiers: baseMods, isComposing: false, defaultPrevented: false } },
    { event: { key: "a", modifiers: baseMods, isComposing: false, defaultPrevented: false }, deps: { overlayOpen: true } },
    { event: { key: "a", modifiers: baseMods, isComposing: false, defaultPrevented: false }, deps: { hasTextSelection: true } },
    { event: { key: "a", modifiers: baseMods, isComposing: false, defaultPrevented: false }, deps: { composerFocused: true } },
  ];
  for (const c of cases) {
    const ctx = makeDeps(c.deps);
    expect(handleTypeToFocus(c.event, ctx.deps)).toBe("ignored");
    expect(ctx.focused()).toBe(0);
    expect(ctx.appended()).toEqual([]);
  }
});
