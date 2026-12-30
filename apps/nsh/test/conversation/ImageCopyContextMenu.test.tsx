import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAaQAAAFAAQMAAADJV5riAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURTuC9v///6NPwjoAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gwbCyQw4oeRMAAAACdJREFUeNrtwQEBAAAAgiD/r25IQAEAAAAAAAAAAAAAAAAAAADArwFDgAAB3wYI4QAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0xMi0yN1QxMTozNjo0OCswMDowMCW7B18AAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMTItMjdUMTE6MzY6NDgrMDA6MDBU5r/jAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTEyLTI3VDExOjM2OjQ4KzAwOjAwA/OePAAAAABJRU5ErkJggg==";
const NOW = "2026-12-30T03:30:00.000Z";

function makeBootstrap(locale: "en" | "zh") {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale },
    projects: [],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
  };
}

test("right-clicking chat image bubbles, attachment cards, and full-screen ViewerPicture copies image with toast feedback (#8488)", async () => {
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  let pic1Fetches = 0;
  let card1Fetches = 0;
  const messages = [
    {
      id: "m1",
      role: "user",
      content: "Sent image:\n\n![sent-chart.png](attachment:team-demo/pic1.png)",
      createdAt: NOW,
    },
    {
      id: "m2",
      role: "assistant",
      content:
        "Received attachments:\n\n![card-shot.png](attachment:team-demo/card1.png)\n[report.pdf](attachment:team-demo/doc1.pdf)",
      createdAt: NOW,
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    localeSettings: { languages: ["en-US"] },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap("en") },
      "GET *messages*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/attachments/pic1*": () => {
        pic1Fetches += 1;
        return { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from(SAMPLE_PNG_B64, "base64") };
      },
      "GET *api/attachments/card1*": () => {
        card1Fetches += 1;
        return { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from(SAMPLE_PNG_B64, "base64") };
      },
    },
  });

  await app.waitFor("message-image-pic1");
  await app.waitFor("message-image-card1");
  await app.waitUntil(() => pic1Fetches >= 1 && card1Fetches >= 1);

  const fetchesBeforeBubbleCopy = pic1Fetches;
  await app.rightClick("message-image-pic1");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("Copy image");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => pic1Fetches > fetchesBeforeBubbleCopy);
  await app.waitUntil(() => app.texts().some((line) => line === "Copied"));
  await app.screenshot(`${captureDir}/01-chat-image-copy-toast.png`).catch(() => undefined);

  const fetchesBeforeCardCopy = card1Fetches;
  await app.rightClick("message-image-card1");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("Copy image");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => card1Fetches > fetchesBeforeCardCopy);

  await app.press("message-image-pic1");
  await app.waitFor("viewer-picture-pic1");
  const fetchesBeforeViewerCopy = pic1Fetches;
  await app.rightClick("viewer-picture-pic1");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("Copy image");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => pic1Fetches > fetchesBeforeViewerCopy);
  await app.screenshot(`${captureDir}/02-viewer-image-copy-toast.png`).catch(() => undefined);
});

test("right-clicking a received chat image in zh-CN shows 复制图片 and copies with toast (#8488)", async () => {
  let picZhFetches = 0;
  const messages = [
    {
      id: "m1",
      role: "assistant",
      content: "这是收到的图片：\n\n![zh-shot.png](attachment:team-demo/piczh.png)",
      createdAt: NOW,
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    localeSettings: { languages: ["zh-CN"] },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap("zh") },
      "GET *messages*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/attachments/piczh*": () => {
        picZhFetches += 1;
        return { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from(SAMPLE_PNG_B64, "base64") };
      },
    },
  });

  await app.waitFor("message-image-piczh");
  await app.waitUntil(() => picZhFetches >= 1);
  const fetchesBeforeCopy = picZhFetches;
  await app.rightClick("message-image-piczh");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("复制图片");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => picZhFetches > fetchesBeforeCopy);
  await app.waitUntil(() => app.texts().some((line) => line === "已复制"));
});
