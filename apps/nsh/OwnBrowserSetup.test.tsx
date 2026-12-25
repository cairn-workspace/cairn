import { expect, open, test } from "nsh/test";

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

test("own browser setup card renders all steps, surfaces stuck step on retry, and auto-continues on connect", async () => {
  const app = await open("./test/own-browser-setup-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 760,
    height: 760,
  });
  await app.waitFor("own-browser-stage");
  await app.waitFor("own-browser-setup-install");
  expect(app.shows("482 910")).toBe(true);

  await app.press("own-browser-setup-retry");
  await app.waitFor("own-browser-setup-stuck");
  await maybeShoot(app, "own-browser-setup-after");

  await app.press("simulate-connect");
  await app.waitUntil(() => app.shows("text:continued:not-connected"));

  await app.press("mode-pairing");
  await app.waitFor("own-browser-setup-continue");
  await app.press("own-browser-setup-skip");
  await app.waitUntil(() => app.shows("text:skipped:pairing"));
});
