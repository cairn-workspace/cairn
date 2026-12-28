import { expect, test } from "nsh/test";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../src/lib/shortcuts";

test("SHORTCUTS defines unique bindings and drives SHORTCUT_GROUPS as single source of truth", () => {
  const specs = Object.values(SHORTCUTS);
  const bindings = specs.flatMap((s) => ("binding" in s ? [s.binding] : []));
  expect(new Set(bindings).size).toBe(bindings.length);

  for (const spec of specs) {
    expect(spec.keys.length).toBeGreaterThan(0);
  }

  expect(SHORTCUTS.openSettings.binding).toBe("mod+,");
  expect(SHORTCUTS.openSettings.keys).toEqual(["⌘", ","]);
  expect(SHORTCUTS.shortcutsHelp.binding).toBe("mod+/");
  expect(SHORTCUTS.shortcutsHelp.keys).toEqual(["⌘", "/"]);
  expect(SHORTCUTS.voiceInput.binding).toBe("mod+shift+d");
  expect(SHORTCUTS.voiceInput.keys).toEqual(["⇧", "⌘", "D"]);
  expect(SHORTCUTS.toggleRightPanel.binding).toBe("mod+.");
  expect(SHORTCUTS.toggleRightPanel.keys).toEqual(["⌘", "."]);
  expect(SHORTCUTS.toggleRightExpand.binding).toBe("mod+shift+.");
  expect(SHORTCUTS.toggleRightExpand.keys).toEqual(["⇧", "⌘", "."]);
  expect(SHORTCUTS.openRunners.binding).toBe("mod+shift+e");
  expect(SHORTCUTS.openRunners.keys).toEqual(["⇧", "⌘", "E"]);
  expect(SHORTCUTS.openWorktrees.binding).toBe("alt+shift+mod+w");
  expect(SHORTCUTS.openWorktrees.keys).toEqual(["⌥", "⇧", "⌘", "W"]);

  const groupedKeys = SHORTCUT_GROUPS.flatMap((g) => g.items.map((i) => i.keys.join("+")));
  expect(groupedKeys).toContain("⇧+⌘+.");
  expect(groupedKeys).toContain("⇧+⌘+E");
  expect(groupedKeys).toContain("⌥+⇧+⌘+W");
  expect(groupedKeys).toContain("⌘+/");
});
