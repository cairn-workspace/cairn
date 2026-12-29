import { expect, open, test } from "nsh/test";

const openPane = () =>
  open("./test/streaming-scroll-freedom-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 960,
    height: 600,
  });

const pushChunks = async (app: Awaited<ReturnType<typeof openPane>>, count: number, waitMs = 100) => {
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
  await pushChunks(app, 3, 120);
  await app.waitFor("live-reply");
  await app.wait(200);

  // Small upward scroll strictly inside NEAR_END_PX (48px)
  await app.scroll("conversation-scroll", -30);
  await app.wait(150);

  const anchorSelector = "text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。";
  const anchorBefore = app.layout(anchorSelector);
  expect(anchorBefore).not.toBeNull();

  await pushChunks(app, 12, 100);
  await app.wait(300);

  const anchorAfterStream = app.layout(anchorSelector);
  expect(anchorAfterStream).not.toBeNull();
  expect(Math.abs(anchorAfterStream!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);

  await app.press("finish-stream");
  await app.wait(300);

  const anchorAfterFinish = app.layout(anchorSelector);
  expect(anchorAfterFinish).not.toBeNull();
  expect(Math.abs(anchorAfterFinish!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);
});

test("wheel-up during streaming detaches and reveals jump-to-latest; scrolling back down resumes following", async () => {
  const app = await openPane();
  await app.waitFor("text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。");
  await app.wait(300);

  await app.press("start-stream");
  await pushChunks(app, 3, 120);
  await app.waitFor("live-reply");
  await app.wait(200);

  const anchorSelector = "text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。";
  await app.wheel("conversation-scroll", { y: -40 });
  await app.wait(150);

  const anchorBefore = app.layout(anchorSelector);
  expect(anchorBefore).not.toBeNull();

  await pushChunks(app, 12, 100);
  await app.wait(300);

  const anchorAfter = app.layout(anchorSelector);
  expect(anchorAfter).not.toBeNull();
  expect(Math.abs(anchorAfter!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);

  // Scroll further up and confirm jump-to-latest appears
  await app.scroll("conversation-scroll", -600);
  await app.wait(150);
  await pushChunks(app, 6, 100);
  await app.wait(200);
  expect(app.shows("scroll-to-latest")).toBe(true);

  // Press jump-to-latest to re-pin and verify streaming resumes following bottom
  await app.press("scroll-to-latest");
  await app.wait(300);
  await pushChunks(app, 3, 120);
  await app.wait(250);
  const latestChunk = "text:流式段落 #24：这是持续生成的长回复内容，用于验证用户上翻时视口不会被强制拉回底部。";
  const latestBox = app.layout(latestChunk);
  expect(latestBox).not.toBeNull();
  expect(latestBox!.clipped).toBe(false);
});

test("pinned streaming without scrolling up keeps latest streamed chunk in view", async () => {
  const app = await openPane();
  await app.waitFor("text:历史回复 7：这一段用于撑起足够的垂直滚动高度，并作为滚动位置锚点检查是否被强制往下拖拽。");
  await app.wait(300);

  await app.press("start-stream");
  await pushChunks(app, 10, 120);
  await app.wait(250);

  const latestChunk = "text:流式段落 #10：这是持续生成的长回复内容，用于验证用户上翻时视口不会被强制拉回底部。";
  const latestBox = app.layout(latestChunk);
  expect(latestBox).not.toBeNull();
  expect(latestBox!.clipped).toBe(false);
});
