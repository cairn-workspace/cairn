import { expect, open, test } from "nsh/test";

const ANCHOR_SELECTOR = "text:BULK-ANCHOR-108 — Code analysis snapshot #108";

const openStressPane = () =>
  open("../bulk-streaming-scroll-stress-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1080,
    height: 700,
  });

const pushConcurrentBurst = async (
  app: Awaited<ReturnType<typeof openStressPane>>,
  ticks: number,
) => {
  for (let i = 0; i < ticks; i++) {
    await app.press("push-chunk");
    await app.press("tick-tasks");
    await app.wait(40);
  }
};

test("220 rich messages and 56 tasks stay scroll-stable during concurrent streaming and settle without stuck spinner", async () => {
  const app = await openStressPane();
  await app.waitFor(ANCHOR_SELECTOR);
  await app.waitFor("text:STRESS_METRICS messages=220 tasks=56 running=0");
  await app.wait(250);

  await app.press("start-stream");
  await pushConcurrentBurst(app, 3);
  await app.waitFor("live-reply");
  await app.wait(150);

  await app.scroll("conversation-scroll", -80);
  await app.wait(200);

  const anchorBefore = app.layout(ANCHOR_SELECTOR);
  expect(anchorBefore).not.toBeNull();

  const startedAt = Date.now();
  await pushConcurrentBurst(app, 12);
  await app.wait(250);
  const elapsedMs = Date.now() - startedAt;

  const anchorAfterStream = app.layout(ANCHOR_SELECTOR);
  expect(anchorAfterStream).not.toBeNull();
  expect(Math.abs(anchorAfterStream!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);
  expect(elapsedMs).toBeLessThan(15_000);

  await app.press("finish-stream");
  await app.wait(250);

  const anchorAfterFinish = app.layout(ANCHOR_SELECTOR);
  expect(anchorAfterFinish).not.toBeNull();
  expect(Math.abs(anchorAfterFinish!.y - anchorBefore!.y)).toBeLessThanOrEqual(2);
  expect(app.shows("live-reply")).toBe(false);
  await app.waitFor("text:STRESS_METRICS messages=221 tasks=56 running=0");
});

test("deep upward scroll in 220-message thread shows jump-to-latest and re-pins smoothly to latest streamed chunk", async () => {
  const app = await openStressPane();
  await app.waitFor(ANCHOR_SELECTOR);
  await app.wait(200);

  await app.press("start-stream");
  await pushConcurrentBurst(app, 2);
  await app.waitFor("live-reply");
  await app.wait(200);

  await app.scroll("conversation-scroll", -120);
  await app.wait(150);
  await app.scroll("conversation-scroll", -900);
  await app.wait(200);
  await pushConcurrentBurst(app, 6);
  await app.waitFor("scroll-to-latest");
  expect(app.shows("scroll-to-latest")).toBe(true);

  await app.press("scroll-to-latest");
  await app.wait(250);
  await pushConcurrentBurst(app, 3);
  await app.wait(250);

  const latestChunk =
    "text:STREAM-STRESS-CHUNK-11: concurrent markdown update while reading 220-message history.";
  const latestBox = app.layout(latestChunk);
  expect(latestBox).not.toBeNull();
  expect(latestBox!.clipped).toBe(false);

  await app.press("finish-stream");
  await app.wait(200);
  expect(app.shows("live-reply")).toBe(false);
});
