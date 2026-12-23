import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

test("a search field on glass is a plain field, and stays a capsule everywhere else", async () => {
  const app = await open("./test/on-glass-entry.tsx", { platform: "macos", width: 400, height: 400 });
  const rounded = (id: string) => Boolean(app.viewStyle(`id:${id}-field`)?.cornerRadii);
  await app.waitFor("in-popover");
  expect(rounded("in-popover")).toBe(false);
  expect(rounded("on-page")).toBe(true);
  expect(rounded("in-card")).toBe(true);
});

test("a window opened from glass starts on its own ground", async () => {
  const app = await open("./test/on-glass-entry.tsx", { platform: "macos", width: 400, height: 400 });
  await app.press("open-window");
  await app.waitFor("in-own-window");
  expect(Boolean(app.viewStyle("id:in-own-window-field")?.cornerRadii)).toBe(true);
});
