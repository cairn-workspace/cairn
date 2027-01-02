import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;

const makeCardSvg = (title: string, subtitle: string, c1: string, c2: string, w = 640, h = 420) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="${w}" height="${h}" rx="20" fill="url(#g)"/>
    <circle cx="${Math.round(w * 0.78)}" cy="${Math.round(h * 0.3)}" r="${Math.round(Math.min(w, h) * 0.22)}" fill="#ffffff" fill-opacity="0.16"/>
    <text x="44" y="${Math.round(h * 0.48)}" font-family="-apple-system, PingFang SC, sans-serif" font-size="38" font-weight="600" fill="#ffffff">${title}</text>
    <text x="44" y="${Math.round(h * 0.62)}" font-family="-apple-system, PingFang SC, sans-serif" font-size="22" fill="#ffffff" fill-opacity="0.88">${subtitle}</text>
  </svg>`;

const IMGS: Record<string, string> = {
  "u-img-1": makeCardSvg("老板图 1", "UserBubble 扇形卡 1", "#1e3a8a", "#2563eb"),
  "u-img-2": makeCardSvg("老板图 2", "UserBubble 扇形卡 2", "#0f766e", "#14b8a6"),
  "u-img-3": makeCardSvg("老板图 3", "UserBubble 扇形卡 3", "#7c2d12", "#ea580c"),
  "a-img-1": makeCardSvg("总管图 1", "Assistant 单回复多图 1", "#312e81", "#6366f1"),
  "a-img-2": makeCardSvg("总管图 2", "Assistant 单回复多图 2", "#065f46", "#10b981"),
  "a-img-3": makeCardSvg("总管图 3", "Assistant 单回复多图 3", "#831843", "#ec4899"),
  "w-img-1": makeCardSvg("交付图 1", "worker-attach-1", "#334155", "#64748b"),
  "w-img-2": makeCardSvg("交付图 2", "worker-attach-2", "#0369a1", "#38bdf8"),
  "w-img-3": makeCardSvg("交付图 3", "worker-attach-3", "#4c1d95", "#a78bfa"),
  "inline-1": makeCardSvg("列表图", "列表项 - ![...](attachment:...)", "#14532d", "#22c55e"),
  "qa-img-1": makeCardSvg("回执图 1", "QuestionReceipt 回答附图 1", "#713f12", "#eab308"),
  "qa-img-2": makeCardSvg("回执图 2", "QuestionReceipt 回答附图 2", "#1e293b", "#475569"),
  "side-wide": makeCardSvg("侧栏宽图", "SideChat 窄栏宽度约束 900×500", "#0c4a6e", "#0284c7", 900, 500),
};

const REPORT_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
body{margin:0;padding:24px;font-family:-apple-system,PingFang SC,sans-serif;background:#f8fafc;color:#0f172a}
.hero{background:linear-gradient(135deg,#0f172a,#1e40af);color:#fff;padding:20px;border-radius:14px;margin-bottom:14px}
h1{margin:0 0 6px;font-size:20px}p{margin:0;font-size:13px;opacity:.9}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:12px}
</style></head><body><div class="hero"><h1>HTML 报告实时预览</h1><p>老板发与总管发应统一走 PageCard</p></div><div class="grid"><div class="card"><b>状态</b><br/>320 × 180 缩略图</div><div class="card"><b>对齐</b><br/>老板靠右 / 总管靠左</div></div></body></html>`;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function buildNetwork(messages: unknown[]) {
  return {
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
    "GET *conversations/chief-1/messages*": { status: 200, body: { messages, records: [] } },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/events*": sse(),
    "GET *api/attachments/*": (req: { url: string }) => {
      const m = /\/api\/attachments\/([^/?#]+)/.exec(req.url);
      const id = m?.[1] ?? "";
      if (id.includes("html")) {
        return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: REPORT_HTML };
      }
      const svg = IMGS[id] ?? IMGS["a-img-1"]!;
      return { status: 200, headers: { "content-type": "image/svg+xml" }, body: svg };
    },
    "POST */btw*": {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        ok: true,
        question: "看看宽图",
        answer: "侧栏里发一张 900×500 宽图：\n\n![side-wide.png](attachment:team-demo/side-wide.png)",
        mode: "isolated_read_only",
        cacheSafe: true,
        toolsDisabled: true,
        persisted: false,
        contextTruncated: false,
      },
    },
  };
}

const THREE_IMG_COMPARE = [
  {
    id: "m-user-3",
    role: "user",
    content: "这是我发的三张图：\n\n![u1.png](attachment:team-demo/u-img-1.png)\n![u2.png](attachment:team-demo/u-img-2.png)\n![u3.png](attachment:team-demo/u-img-3.png)",
    createdAt: NOW,
  },
  {
    id: "m-chief-3",
    role: "assistant",
    content: "这是总管单条回复发的三张图：\n\n![a1.png](attachment:team-demo/a-img-1.png)\n![a2.png](attachment:team-demo/a-img-2.png)\n![a3.png](attachment:team-demo/a-img-3.png)",
    createdAt: NOW + 5_000,
  },
];

const WORKER_ATTACH_MESSAGES = [
  { id: "worker-attach-w1", role: "assistant", content: "![w1.png](attachment:team-demo/w-img-1.png)", createdAt: NOW + 10_000 },
  { id: "worker-attach-w2", role: "assistant", content: "![w2.png](attachment:team-demo/w-img-2.png)", createdAt: NOW + 11_000 },
  { id: "worker-attach-w3", role: "assistant", content: "![w3.png](attachment:team-demo/w-img-3.png)", createdAt: NOW + 12_000 },
];

const HTML_AND_LIST_MESSAGES = [
  { id: "m-user-html", role: "user", content: "![owner-report.html](attachment:team-demo/u-html-1.html)", createdAt: NOW + 20_000 },
  { id: "m-chief-html", role: "assistant", content: "![chief-report.html](attachment:team-demo/a-html-1.html)", createdAt: NOW + 22_000 },
  { id: "m-chief-list", role: "assistant", content: "列表中嵌入截图：\n\n- ![inline-1.png](attachment:team-demo/inline-1.png)", createdAt: NOW + 25_000 },
];

const HTML_PARITY_ONLY = [
  { id: "m-user-html", role: "user", content: "![owner-report.html](attachment:team-demo/u-html-1.html)", createdAt: NOW + 20_000 },
  { id: "m-chief-html", role: "assistant", content: "![chief-report.html](attachment:team-demo/a-html-1.html)", createdAt: NOW + 22_000 },
];

const INLINE_CHIPS_MESSAGE = [
  {
    id: "m-inline-chips",
    role: "assistant",
    content: "对比 [图A.png](attachment:team-demo/a-img-1.png) 和 [图B.png](attachment:team-demo/a-img-2.png) 的排版。",
    createdAt: NOW + 28_000,
  },
];

const QA_MESSAGES = [
  {
    id: "m-qa-1",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-parity-1",
      status: "answered",
      questions: [{ header: "截图确认", question: "请确认两张截图样式", options: [], multiSelect: false }],
      answers: [
        {
          header: "截图确认",
          text: "看这两张补充图：",
          attachments: [
            "![qa1.png](attachment:team-demo/qa-img-1.png)",
            "![qa2.png](attachment:team-demo/qa-img-2.png)",
          ],
        },
      ],
    }),
    createdAt: NOW + 30_000,
  },
];

const openApp = (messages: unknown[], colorScheme: "light" | "dark" = "light") =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: colorScheme },
    network: buildNetwork(messages),
  });

test("after parity screenshots and full behavioral assertions for owner vs coordinator attachments", async () => {
  // 1. Light 3-img compare: BOTH owner and coordinator render attachment-fan; owner right-aligned, chief left-aligned; MediaViewer flips 1/3 -> 2/3 -> 3/3.
  const s1 = await openApp(THREE_IMG_COMPARE, "light");
  await s1.waitFor("message-image-u-img-1");
  await s1.waitFor("message-image-a-img-1");
  await s1.wait(600);
  expect(s1.count("attachment-fan")).toBe(2);
  const ownerStack = s1.layout("message-image-u-img-3")!;
  const chiefStack = s1.layout("message-image-a-img-1")!;
  expect(ownerStack.x).toBeGreaterThan(chiefStack.x + 200);
  await captureStep(s1, "01-after-light-3imgs-compare", { settleFrames: 0 });

  // Words selected in the owner's own message open the reply box; the menu still quotes the whole message.
  await s1.drag("text:这是我发的三张图：", { x: 80 });
  await s1.waitFor("selection-comment-input");
  await s1.keyboard.press("Escape");
  await s1.waitUntil(() => !s1.shows("selection-comment-input"));
  await s1.rightClick("text:这是我发的三张图：");
  await s1.waitUntil(() => s1.menu() !== null);
  await s1.chooseMenuItem("引用追问");
  await s1.waitFor("composer-quote");
  await s1.press("composer-quote-clear");

  // Verify chief 3-img fan opens MediaViewer with 1 / 3 -> 2 / 3 -> 3 / 3.
  await s1.press("message-image-a-img-1");
  await s1.waitFor("media-viewer");
  await s1.waitFor("1 / 3");
  await s1.press("media-viewer-right");
  await s1.waitFor("2 / 3");
  await s1.press("media-viewer-right");
  await s1.waitFor("3 / 3");
  await s1.keyboard.press("escape");
  await s1.waitUntil(() => !s1.shows("media-viewer"));

  // 2. Consecutive worker-attach-* messages coalesce into ONE left-aligned fan with zero copy-reply footer.
  const s2 = await openApp(WORKER_ATTACH_MESSAGES, "light");
  await s2.waitFor("attachment-fan");
  await s2.waitFor("message-image-w-img-1");
  await s2.waitFor("message-image-w-img-3");
  await s2.wait(600);
  expect(s2.count("attachment-fan")).toBe(1);
  expect(s2.shows("copy-reply")).toBe(false);
  await captureStep(s2, "02-after-light-worker-attach", { settleFrames: 0 });
  await s2.press("message-image-w-img-1");
  await s2.waitFor("1 / 3");
  await s2.keyboard.press("escape");
  await s2.waitUntil(() => !s2.shows("media-viewer"));

  // 3. Owner single .html & chief single .html BOTH render live PageCard; list-prefixed image parses cleanly.
  const s3 = await openApp(HTML_AND_LIST_MESSAGES, "light");
  await s3.waitFor("page-card-u-html-1");
  await s3.waitFor("page-card-a-html-1");
  await s3.waitFor("message-image-inline-1");
  await s3.waitFor("output-thumbnail-u-html-1");
  await s3.waitFor("output-thumbnail-a-html-1");
  await s3.wait(900);
  expect(s3.layout("page-card-u-html-1")!.x).toBeGreaterThan(s3.layout("page-card-a-html-1")!.x + 150);
  await captureStep(s3, "03-after-light-html-and-list", { settleFrames: 0 });

  // 3b. Unclipped full-viewport HTML PageCard parity (owner right vs chief left, both 320x180 thumbnails 100% visible).
  const s3b = await openApp(HTML_PARITY_ONLY, "light");
  await s3b.waitFor("page-card-u-html-1");
  await s3b.waitFor("page-card-a-html-1");
  await s3b.waitFor("output-thumbnail-u-html-1");
  await s3b.waitFor("output-thumbnail-a-html-1");
  await s3b.wait(900);
  expect(s3b.layout("page-card-u-html-1")!.x).toBeGreaterThan(s3b.layout("page-card-a-html-1")!.x + 150);
  await captureStep(s3b, "03b-after-light-html-parity", { settleFrames: 0 });

  // 3c. Inline image chips: right-click shows 复制图片, click opens MediaViewer with 1 / 2 -> 2 / 2.
  const s3c = await openApp(INLINE_CHIPS_MESSAGE, "light");
  await s3c.waitFor("open-mention-team-demo/a-img-1.png");
  await s3c.waitFor("open-mention-team-demo/a-img-2.png");
  await s3c.rightClick("open-mention-team-demo/a-img-1.png");
  await s3c.waitUntil(() => s3c.menu() !== null);
  await s3c.chooseMenuItem("复制图片");
  await s3c.waitUntil(() => s3c.menu() === null);
  await s3c.waitFor("toast-banner");
  await s3c.press("open-mention-team-demo/a-img-1.png");
  await s3c.waitFor("media-viewer");
  await s3c.waitFor("1 / 2");
  await s3c.press("media-viewer-right");
  await s3c.waitFor("2 / 2");
  await s3c.keyboard.press("escape");
  await s3c.waitUntil(() => !s3c.shows("media-viewer"));

  // 4. QuestionReceipt multi-image AttachmentStack aligns LEFT with answer text.
  const s4 = await openApp(QA_MESSAGES, "light");
  await s4.waitFor("question-receipt-toggle-ask-parity-1");
  await s4.press("question-receipt-toggle-ask-parity-1");
  await s4.waitFor("message-image-qa-img-1");
  await s4.wait(500);
  const answerText = s4.layout("text:看这两张补充图：")!;
  const receiptStack = s4.layout("attachment-stack-canvas")!;
  expect(Math.abs(receiptStack.x - answerText.x)).toBeLessThanOrEqual(16);
  await captureStep(s4, "04-after-light-question-receipt", { settleFrames: 0 });

  // 5. SideChat narrow pane wide image stays strictly within side-chat-tab bounds.
  const s5 = await openApp([{ id: "m-hi", role: "user", content: "准备侧栏测试", createdAt: NOW }], "light");
  await s5.waitFor("composer-input");
  await s5.type("composer-input", "/side-chat 看看宽图");
  await s5.keyboard.press("enter");
  await s5.waitFor("side-chat-tab");
  await s5.waitFor("message-image-side-wide");
  await s5.wait(600);
  const sidePane = s5.layout("side-chat-tab")!;
  const sideImg = s5.layout("message-image-side-wide")!;
  expect(sideImg.x + sideImg.width).toBeLessThanOrEqual(sidePane.x + sidePane.width + 2);
  await captureStep(s5, "05-after-light-sidechat-wide", { settleFrames: 0 });

  // SideChat assistant reply right-click shows 引用追问.
  await s5.rightClick("text:侧栏里发一张 900×500 宽图：");
  await s5.waitUntil(() => s5.menu() !== null);
  await s5.chooseMenuItem("引用追问");
  await s5.waitUntil(() => s5.menu() === null);
  await s5.waitFor("composer-quote");

  // 6. Dark mode 3-img compare.
  const s6 = await openApp(THREE_IMG_COMPARE, "dark");
  await s6.waitFor("message-image-u-img-1");
  await s6.waitFor("message-image-a-img-1");
  await s6.wait(600);
  expect(s6.count("attachment-fan")).toBe(2);
  await captureStep(s6, "06-after-dark-3imgs-compare", { settleFrames: 0 });
});
