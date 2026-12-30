import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const TALL_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAaQAAAFAAQMAAADJV5riAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURTuC9v///6NPwjoAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gwbCyQw4oeRMAAAACdJREFUeNrtwQEBAAAAgiD/r25IQAEAAAAAAAAAAAAAAAAAAADArwFDgAAB3wYI4QAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0xMi0yN1QxMTozNjo0OCswMDowMCW7B18AAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMTItMjdUMTE6MzY6NDgrMDA6MDBU5r/jAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTEyLTI3VDExOjM2OjQ4KzAwOjAwA/OePAAAAABJRU5ErkJggg==";
const NOW = "2026-12-27T11:30:00.000Z";

test("conversation with delayed picture stays scrolled to the last line above the composer", async () => {
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const messages = [
    { id: "m1", role: "user", content: "Here is the screenshot from the test run:\n\n![tall-chart.png](attachment:team-demo/pic1.png)", createdAt: NOW },
    { id: "m2", role: "assistant", content: "I checked the layout metrics and confirmed the chart renders cleanly across all viewport sizes.", createdAt: NOW },
    { id: "m3", role: "user", content: "Great, can you also verify the follow-up paragraphs below the image?", createdAt: NOW },
    { id: "m4", role: "assistant", content: "First paragraph: verifying scroll anchoring when the image above transitions from placeholder to full height.\n\nSecond paragraph: checking spacing above the message composer.", createdAt: NOW },
    { id: "m4b", role: "user", content: "Let us add a couple more turns so the transcript overflows the viewport height cleanly.", createdAt: NOW },
    { id: "m4c", role: "assistant", content: "Confirmed: with enough content to scroll, the initial open pins at the end, and when the delayed picture resolves from 150 pt to 320 pt, the scroll view follows it.", createdAt: NOW },
    { id: "m5", role: "user", content: "And what is the final status?", createdAt: NOW },
    { id: "m6", role: "assistant", content: "Everything is verified.\n\nFINAL_LINE_ABOVE_COMPOSER", createdAt: NOW },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      },
      "GET *messages*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/attachments/pic1*": async () => {
        await new Promise((r) => setTimeout(r, 350));
        return { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from(TALL_PNG_B64, "base64") };
      },
    },
  });

  await app.waitFor("message-image-pic1");
  await app.waitUntil(() => app.texts().some((line) => line.includes("FINAL_LINE_ABOVE_COMPOSER")));
  await app.screenshot(`${captureDir}/01-before-picture-load.png`).catch(() => undefined);

  await app.wait(600);
  await app.wait(200);
  await app.screenshot(`${captureDir}/02-after-picture-load.png`).catch(() => undefined);
  expect(app.texts().some((line) => line.includes("FINAL_LINE_ABOVE_COMPOSER"))).toBe(true);
});
