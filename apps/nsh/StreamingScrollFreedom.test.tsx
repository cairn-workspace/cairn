import { expect, open, test } from "nsh/test";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const PACE_MS = process.env.CAIRN_RECORD_PACE ? 220 : 100;

const shoot = async (app: Awaited<ReturnType<typeof openPane>>, name: string) => {
  try {
    const picture = await app.screenshot(`${SHOT_DIR}/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
};

const openPane = () =>
  open("./test/streaming-scroll-freedom-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 960,
    height: 600,
  });

const pushChunks = async (app: Awaited<ReturnType<typeof openPane>>, count: number, waitMs = PACE_MS) => {
  for (let i = 0; i < count; i++) {
    await app.press("push-chunk");
    await app.wait(waitMs);
  }
};

test("small upward scroll within 48px near-end detaches immediately during streaming and never drags viewport down", async () => {
  const app = await openPane();
  await app.waitFor("text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。");
  await app.wait(300);

  await app.press("start-stream");
  await pushChunks(app, 3, PACE_MS);
  await app.waitFor("live-reply");
  await app.wait(200);
  await shoot(app, "01-pinned-streaming");

  // Small upward scroll strictly inside NEAR_END_PX (48px)
  await app.scroll("conversation-scroll", -30);
  await app.wait(250);

  const anchorSelector = "text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。";
  const anchorBefore = app.layout(anchorSelector);
  expect(anchorBefore).not.toBeNull();
  await shoot(app, "02-after-small-scroll-up");

  await pushChunks(app, 12, PACE_MS);
  await app.wait(300);

  const anchorAfterStream = app.layout(anchorSelector);
  await shoot(app, "03-after-12-more-chunks");
  expect(anchorAfterStream).not.toBeNull();
  expect(Math.abs(anchorAfterStream!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);

  await app.press("finish-stream");
  await app.wait(300);

  const anchorAfterFinish = app.layout(anchorSelector);
  await shoot(app, "04-after-stream-settled");
  expect(anchorAfterFinish).not.toBeNull();
  expect(Math.abs(anchorAfterFinish!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);
});

test("wheel-up during streaming detaches and reveals jump-to-latest; scrolling back down resumes following", async () => {
  const app = await openPane();
  await app.waitFor("text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。");
  await app.wait(300);

  await app.press("start-stream");
  await pushChunks(app, 3, PACE_MS);
  await app.waitFor("live-reply");
  await app.wait(200);

  const anchorSelector = "text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。";
  try {
    await app.wheel("conversation-scroll", { y: -40 });
  } catch (err) {
    if ((err as { code?: string })?.code === "ERR_NSH_TEST_UNSUPPORTED") {
      await app.scroll("conversation-scroll", -40);
    } else {
      throw err;
    }
  }
  await app.wait(200);

  const anchorBefore = app.layout(anchorSelector);
  expect(anchorBefore).not.toBeNull();

  await pushChunks(app, 12, PACE_MS);
  await app.wait(300);

  const anchorAfter = app.layout(anchorSelector);
  expect(anchorAfter).not.toBeNull();
  expect(Math.abs(anchorAfter!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);

  // Scroll further up and confirm jump-to-latest appears
  await app.scroll("conversation-scroll", -600);
  await app.wait(200);
  await pushChunks(app, 6, PACE_MS);
  await app.wait(250);
  expect(app.shows("scroll-to-latest")).toBe(true);
  await shoot(app, "05-jump-to-latest-visible");

  // Press jump-to-latest to re-pin and verify streaming resumes following bottom
  await app.press("scroll-to-latest");
  await app.wait(300);
  await pushChunks(app, 3, PACE_MS);
  await app.wait(250);
  const latestChunk = "text:流式段落 #24：这是持续生成的长回复内容，用于验证用户上翻时视口不会被强制拉回底部。";
  const latestBox = app.layout(latestChunk);
  expect(latestBox).not.toBeNull();
  expect(latestBox!.clipped).toBe(false);
  await shoot(app, "06-resumed-bottom-follow");
});

test("pinned streaming without scrolling up keeps latest streamed chunk in view", async () => {
  const app = await openPane();
  await app.waitFor("text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。");
  await app.wait(300);

  await app.press("start-stream");
  await pushChunks(app, 10, PACE_MS);
  await app.wait(250);

  const latestChunk = "text:流式段落 #10：这是持续生成的长回复内容，用于验证用户上翻时视口不会被强制拉回底部。";
  const latestBox = app.layout(latestChunk);
  expect(latestBox).not.toBeNull();
  expect(latestBox!.clipped).toBe(false);
});
