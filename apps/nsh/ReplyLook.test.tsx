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

test("charts show titles, checkboxes align with text, and settled answers keep spacing", async () => {
  const app = await open("./test/reply-look-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 760,
    height: 860,
  });
  await app.waitFor("reply-table");
  await app.waitFor("reply-line-chart");
  await app.waitFor("reply-bar-chart");
  await app.waitFor("reply-check-Interactive checked item");
  await app.waitUntil(() => (app.layout("reply-frame")?.height ?? 0) > 0);

  expect(app.shows("Weekly latency")).toBe(true);
  expect(app.shows("Requests by model")).toBe(true);

  const tableBox = app.layout("reply-table")!;
  const checkBox = app.layout("reply-check-Interactive checked item")!;
  expect(Math.abs(checkBox.x - tableBox.x)).toBeLessThanOrEqual(2);

  const liveHeight = app.layout("reply-frame")!.height;
  await app.press("toggle-settled");
  await app.waitUntil(() => !app.shows("live-reply"));
  expect(app.layout("reply-frame")!.height).toBe(liveHeight);

  await maybeShoot(app, "reply-look-after");
});
