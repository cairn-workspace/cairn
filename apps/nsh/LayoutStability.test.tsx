import { expect, open, test } from "nsh/test";
import { shouldFollowLayout } from "./src/lib/transcript-follow";

const SHOT_DIR = "dist/nsh-screenshots";

async function capture(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  await app.screenshot(`${SHOT_DIR}/${name}.png`).catch(() => undefined);
}

test("shouldFollowLayout returns false when idle even if content height grew", () => {
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      moved: 180,
    }),
  ).toBe(false);
});

test("expanding dispatch_task card keeps row anchored with compact readable summary, and streaming reply settles without vertical jump", async () => {
  const app = await open("./test/layout-stability-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 960,
    height: 600,
  });

  await app.waitFor("trace-turn");
  await app.press("trace-turn");
  await app.waitFor("work-tool-row");
  await app.wait(900);

  const beforeBox = app.layout("work-tool-row");
  expect(beforeBox).toBeTruthy();
  await capture(app, "pr4-dispatch-before");

  await app.press("work-tool-row");
  await app.waitFor("work-tool-card");
  await app.wait(450);

  const afterBox = app.layout("work-tool-row");
  expect(afterBox).toBeTruthy();
  expect(Math.abs(afterBox!.y - beforeBox!.y)).toBeLessThanOrEqual(2);

  const allText = app.texts().join("\n");
  expect(allText).not.toContain('{"title":');
  expect(allText).not.toContain('"briefing":');
  expect(allText).not.toContain('"projectId":');
  expect(allText).toContain("修复展开派发卡片与流式落盘时的视口跳动");
  expect(allText).toContain("cairn · Mac mini");

  await capture(app, "pr4-dispatch-after");

  await app.press("stage-streaming");
  await app.waitFor("live-reply");
  await app.wait(900);

  const liveBox = app.layout("live-reply");
  expect(liveBox).toBeTruthy();
  await capture(app, "pr4-streaming");

  await app.press("stage-settled");
  await app.waitUntil(() => !app.shows("live-reply"));
  await app.wait(450);

  const settledCount = app.count("assistant-bubble");
  const settledBox = app.layout(`assistant-bubble >> nth=${settledCount - 1}`);
  expect(settledBox).toBeTruthy();
  expect(Math.abs(settledBox!.y - liveBox!.y)).toBeLessThanOrEqual(2);
  await capture(app, "pr4-settled");
});
