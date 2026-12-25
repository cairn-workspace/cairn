import { expect, open, test } from "nsh/test";

test("charts show titles, checkboxes align with text, and settled answers keep spacing", async () => {
  const app = await open("./test/reply-look-entry.tsx", {
    platform: "macos",
    width: 740,
    height: 1400,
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

  const shotDir = process.env.CAIRN_SHOT_DIR ?? process.env.NSH_SHOT_DIR;
  if (shotDir) {
    await app.screenshot(`${shotDir}/reply-look-after.png`);
  }
});
