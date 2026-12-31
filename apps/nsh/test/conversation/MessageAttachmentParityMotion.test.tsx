import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, resolveActiveHandshake } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;

const makeCardSvg = (title: string, subtitle: string, c1: string, c2: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420" width="640" height="420">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="640" height="420" rx="20" fill="url(#g)"/>
    <circle cx="500" cy="126" r="92" fill="#ffffff" fill-opacity="0.16"/>
    <text x="44" y="200" font-family="-apple-system, PingFang SC, sans-serif" font-size="38" font-weight="600" fill="#ffffff">${title}</text>
    <text x="44" y="260" font-family="-apple-system, PingFang SC, sans-serif" font-size="22" fill="#ffffff" fill-opacity="0.88">${subtitle}</text>
  </svg>`;

const IMGS: Record<string, string> = {
  "u-img-1": makeCardSvg("老板图 1", "UserBubble 扇形卡 1", "#1e3a8a", "#2563eb"),
  "u-img-2": makeCardSvg("老板图 2", "UserBubble 扇形卡 2", "#0f766e", "#14b8a6"),
  "u-img-3": makeCardSvg("老板图 3", "UserBubble 扇形卡 3", "#7c2d12", "#ea580c"),
  "a-img-1": makeCardSvg("总管图 1", "Assistant 统一扇形 1", "#312e81", "#6366f1"),
  "a-img-2": makeCardSvg("总管图 2", "Assistant 统一扇形 2", "#065f46", "#10b981"),
  "a-img-3": makeCardSvg("总管图 3", "Assistant 统一扇形 3", "#831843", "#ec4899"),
};

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

test("chief attachment stack fans, expands to grid, opens MediaViewer 1/3..3/3, and collapses back", async () => {
  const active = await resolveActiveHandshake();
  const hold = (ms: number) => (active ? ms : 0);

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
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-user-3",
              role: "user",
              content: "我发的三张图：\n\n![u1.png](attachment:team-demo/u-img-1.png)\n![u2.png](attachment:team-demo/u-img-2.png)\n![u3.png](attachment:team-demo/u-img-3.png)",
              createdAt: NOW,
            },
            {
              id: "worker-attach-a1",
              role: "assistant",
              content: "![a1.png](attachment:team-demo/a-img-1.png)",
              createdAt: NOW + 4_000,
            },
            {
              id: "worker-attach-a2",
              role: "assistant",
              content: "![a2.png](attachment:team-demo/a-img-2.png)",
              createdAt: NOW + 5_000,
            },
            {
              id: "worker-attach-a3",
              role: "assistant",
              content: "![a3.png](attachment:team-demo/a-img-3.png)",
              createdAt: NOW + 6_000,
            },
          ],
          records: [],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": sse(),
      "GET *api/attachments/*": (req: { url: string }) => {
        const m = /\/api\/attachments\/([^/?#]+)/.exec(req.url);
        return {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
          body: IMGS[m?.[1] ?? "a-img-1"] ?? IMGS["a-img-1"]!,
        };
      },
    },
  });

  await app.waitFor("message-image-u-img-1");
  await app.waitFor("message-image-a-img-1");
  await app.wait(600);
  expect(app.count("attachment-fan")).toBe(2);
  await captureStep(app, "v1-both-fans", { label: "老板靠右扇形 vs 总管合并左对齐扇形", holdMs: hold(1400) });

  // Expand chief coalesced 3-card fan into left-aligned 3-col grid
  await app.press("attachment-stack-toggle >> nth=1");
  await app.waitFor("attachment-grid");
  await app.wait(500);
  await captureStep(app, "v2-chief-grid", { label: "点击展开总管 3 列网格", holdMs: hold(1400) });

  // Open first image in MediaViewer and flip 1/3 -> 2/3 -> 3/3
  await app.press("message-image-a-img-1");
  await app.waitFor("media-viewer");
  await app.waitFor("1 / 3");
  await app.wait(350);
  await captureStep(app, "v3-viewer-1of3", { label: "MediaViewer 第 1/3 张", holdMs: hold(1200) });

  await app.press("media-viewer-right");
  await app.waitFor("2 / 3");
  await app.wait(350);
  await captureStep(app, "v4-viewer-2of3", { label: "翻页至第 2/3 张", holdMs: hold(1200) });

  await app.press("media-viewer-right");
  await app.waitFor("3 / 3");
  await app.wait(350);
  await captureStep(app, "v5-viewer-3of3", { label: "翻页至第 3/3 张", holdMs: hold(1200) });

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("media-viewer"));
  await app.wait(450);

  // Collapse back to fan and rest still at the end for ~2.8s
  await app.press("attachment-stack-toggle >> nth=1");
  await app.waitUntil(() => app.count("attachment-fan") === 2);
  await app.wait(450);
  await captureStep(app, "v6-rest-collapsed", { label: "收起回到扇形静止结尾", holdMs: hold(2800) });
});
