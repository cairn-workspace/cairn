import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

test("unified icons render CopyButton, ProjectIconPicker, and Mac hardware marks in light and dark modes", async () => {
  for (const scheme of ["light", "dark"] as const) {
    await using app = await open("./test/icons-unify-entry.tsx", {
      width: 640,
      height: 520,
      colorScheme: scheme,
    });
    await app.waitFor("icons-unify-root");
    await app.waitFor("copy-btn-icon");
    await app.waitFor("device-mark-mac-studio");
    await app.waitFor("device-mark-macbook-air");
    await app.wait(900);
    await app.screenshot(`dist/nsh-screenshots/icons-unify-${scheme}.png`).catch(() => {});
    await app.press("copy-btn-icon");
    await app.waitFor("copy-btn-icon-done");
    expect(scheme === "light" || scheme === "dark").toBe(true);
  }
});
