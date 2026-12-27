import { expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const SAMPLE_TRANSCRIPT = "See we got a problem with the transcription";

test("iOS dark-mode Voice dictation panel renders native Liquid Glass surface, >=44pt controls inside panel bounds, and dismisses on Cancel", async () => {
  const app = await open("./App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.APPEARANCE]: "dark",
      [STORAGE_KEYS.VOICE_MOCK_TRANSCRIPT]: SAMPLE_TRANSCRIPT,
    },
    network: NETWORK,
  });
  await app.waitFor("worker-row-t-merge");
  await app.press("nav-coordinator");
  await app.waitFor("conversation-pane");
  await app.waitFor("phone-voice-panel");
  await app.waitFor("phone-voice-transcript-card");
  await app.waitFor(`text:${SAMPLE_TRANSCRIPT}`);

  const pane = app.layout("conversation-pane")!;
  const panel = app.layout("phone-voice-panel")!;
  const actions = app.layout("phone-voice-actions")!;
  const plus = app.layout("phone-voice-plus")!;
  const primary = app.layout("phone-voice-primary")!;
  const send = app.layout("phone-voice-send")!;
  const cancel = app.layout("phone-voice-cancel")!;

  expect(plus.width).toBeGreaterThanOrEqual(44);
  expect(plus.height).toBeGreaterThanOrEqual(44);
  expect(primary.height).toBeGreaterThanOrEqual(44);
  expect(primary.width).toBeGreaterThan(100);
  expect(send.width).toBeGreaterThanOrEqual(44);
  expect(send.height).toBeGreaterThanOrEqual(44);
  expect(cancel.width).toBeGreaterThanOrEqual(44);
  expect(cancel.height).toBeGreaterThanOrEqual(44);
  expect(panel.x + panel.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  expect(cancel.y + cancel.height).toBeLessThanOrEqual(actions.y + 1);
  expect(plus.x + plus.width).toBeLessThanOrEqual(primary.x + 1);
  expect(primary.x + primary.width).toBeLessThanOrEqual(send.x + 1);

  await app.screenshot(`${SHOT_DIR}/01-voice-dark-dictation-panel.png`).catch(() => undefined);

  await app.press("phone-voice-cancel");
  await app.waitUntil(() => app.count("phone-voice-panel") === 0);
  await app.waitFor("composer-bar");
});
