import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

test("PopoverWindow reopens immediately when closed programmatically within the toggle debounce window", async () => {
  const app = await open("./test/popover-reopen-entry.tsx", {
    platform: "macos",
    width: 640,
    height: 480,
  });
  await app.waitFor("reopen-trigger");
  for (let i = 0; i < 3; i += 1) {
    await app.press("reopen-trigger");
    await app.waitFor("reopen-item", { timeout: 1500 });
    await app.press("reopen-item");
    await app.waitUntil(() => !app.shows("reopen-item"), { timeout: 1500 });
  }
  await app.press("reopen-trigger");
  await app.waitFor("reopen-item", { timeout: 1500 });
  expect(app.shows("reopen-item")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/01-popover-reopen-open.png").catch(() => undefined);
});
