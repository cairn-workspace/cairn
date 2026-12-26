import { expect, open, test } from "nsh/test";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR;

test("renders mid-stream interrupt freeze, settled order, and double-send single reply in macOS Light mode", async () => {
  const app = await open("./test/chat-interrupt-coalesce-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1120,
    height: 760,
  });

  await app.waitFor("assistant-streaming");
  await app.wait(250);
  if (SHOT_DIR) expect(await app.screenshot(`${SHOT_DIR}/01-mid-stream-interrupt-active.png`)).toBeTruthy();

  await app.press("stage-interrupt-settled");
  await app.wait(250);
  expect(app.shows("assistant-streaming")).toBe(false);
  if (SHOT_DIR) expect(await app.screenshot(`${SHOT_DIR}/02-mid-stream-interrupt-settled.png`)).toBeTruthy();

  await app.press("stage-double-send");
  await app.wait(250);
  if (SHOT_DIR) expect(await app.screenshot(`${SHOT_DIR}/03-double-send-single-reply.png`)).toBeTruthy();
});
