import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SENT_CHART_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
  <rect width="640" height="400" rx="18" fill="#f8fafc"/>
  <rect x="20" y="20" width="600" height="360" rx="14" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5"/>
  <text x="48" y="68" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="22" font-weight="600" fill="#0f172a">Weekly Throughput</text>
  <text x="48" y="94" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13" fill="#64748b">Q4 · 48 tasks completed · 98.4% pass rate</text>
  <rect x="48" y="250" width="56" height="90" rx="8" fill="#cbd5e1"/>
  <rect x="128" y="210" width="56" height="130" rx="8" fill="#94a3b8"/>
  <rect x="208" y="180" width="56" height="160" rx="8" fill="#64748b"/>
  <rect x="288" y="150" width="56" height="190" rx="8" fill="#0f766e"/>
  <rect x="368" y="130" width="56" height="210" rx="8" fill="#0d9488"/>
  <rect x="448" y="112" width="56" height="228" rx="8" fill="#14b8a6"/>
</svg>`;

const CARD_SHOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 480" width="360" height="480">
  <rect width="360" height="480" rx="16" fill="#eef2ff"/>
  <rect x="24" y="24" width="312" height="432" rx="12" fill="#ffffff" stroke="#c7d2fe" stroke-width="1.5"/>
  <circle cx="180" cy="180" r="68" fill="#4f46e5" opacity="0.16"/>
  <circle cx="180" cy="180" r="40" fill="#4f46e5"/>
  <rect x="64" y="292" width="232" height="16" rx="8" fill="#312e81" opacity="0.85"/>
  <rect x="96" y="324" width="168" height="12" rx="6" fill="#6366f1" opacity="0.45"/>
</svg>`;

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
        return { status: 200, headers: { "content-type": "image/svg+xml" }, body: SENT_CHART_SVG };
      },
      "GET *api/attachments/card1*": () => {
        card1Fetches += 1;
        return { status: 200, headers: { "content-type": "image/svg+xml" }, body: CARD_SHOT_SVG };
      },
    },
  });

  await app.waitFor("message-image-pic1");
  await app.waitFor("message-image-card1");
  await app.waitUntil(() => pic1Fetches >= 1 && card1Fetches >= 1);
  await app.wait(250);
  expect(app.texts().some((line) => line.startsWith("Could not load"))).toBe(false);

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

  await app.wait(150);
  await app.press("message-image-card1");
  await app.waitFor("media-viewer");
  await app.waitFor("viewer-picture-card1");
  const fetchesBeforeViewerCopy = card1Fetches;
  await app.rightClick("viewer-picture-card1");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("Copy image");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => card1Fetches > fetchesBeforeViewerCopy);
  await app.waitUntil(() => app.texts().some((line) => line === "Copied"));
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
        return { status: 200, headers: { "content-type": "image/svg+xml" }, body: SENT_CHART_SVG };
      },
    },
  });

  await app.waitFor("message-image-piczh");
  await app.waitUntil(() => picZhFetches >= 1);
  await app.wait(250);
  const fetchesBeforeCopy = picZhFetches;
  await app.rightClick("message-image-piczh");
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem("复制图片");
  await app.waitUntil(() => app.menu() === null);
  await app.waitUntil(() => picZhFetches > fetchesBeforeCopy);
  await app.waitUntil(() => app.texts().some((line) => line === "已复制"));
});
