import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const T0 = Date.parse("2026-12-31T13:00:00.000Z");

const SVG_PREVIEW_1 = `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="110" viewBox="0 0 280 110">
  <rect width="280" height="110" rx="12" fill="#f4f7fb"/>
  <rect x="14" y="14" width="252" height="24" rx="6" fill="#e6edf6"/>
  <rect x="24" y="22" width="84" height="8" rx="4" fill="#3b82f6"/>
  <rect x="14" y="50" width="118" height="44" rx="8" fill="#ffffff" stroke="#d9e2ec"/>
  <rect x="26" y="64" width="64" height="8" rx="4" fill="#64748b"/>
  <rect x="26" y="78" width="90" height="6" rx="3" fill="#cbd5e1"/>
  <rect x="148" y="50" width="118" height="44" rx="8" fill="#ffffff" stroke="#bfdbfe"/>
  <rect x="160" y="64" width="64" height="8" rx="4" fill="#2563eb"/>
  <rect x="160" y="78" width="82" height="6" rx="3" fill="#93c5fd"/>
</svg>`;

const SVG_PREVIEW_2 = `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="110" viewBox="0 0 280 110">
  <rect width="280" height="110" rx="12" fill="#f2faf5"/>
  <rect x="14" y="16" width="252" height="24" rx="6" fill="#dcfce7"/>
  <circle cx="28" cy="28" r="5" fill="#16a34a"/>
  <rect x="42" y="24" width="110" height="8" rx="4" fill="#15803d"/>
  <rect x="14" y="52" width="252" height="42" rx="8" fill="#ffffff" stroke="#bbf7d0"/>
  <rect x="26" y="64" width="140" height="7" rx="3.5" fill="#334155"/>
  <rect x="26" y="77" width="96" height="6" rx="3" fill="#86efac"/>
</svg>`;

const rec = (
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-qa-9021",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

const IMG_STRUCTURED = "![preview.svg](attachment:team-demo/img-ans-1.svg)";
const IMG_LEGACY = "![legacy.svg](attachment:team-demo/img-ans-2.svg)";

const LEGACY_TEXT = [
  "The owner answered the question that paused this work.",
  "- 合并确认: 是否批准合并 Draft PR #9007 到 main？",
  "  Answer: 批准合并",
  `  ${IMG_LEGACY}`,
  "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.",
  "",
  "Approved PR landing workflow (target `main`):",
  "1. Mark the PR ready if still Draft.",
].join("\n");

test("visual acceptance: answered Ask User renders localized structured Q&A with unified image thumbnails and zero English instructions", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      {
        id: "t-qa-9021",
        title: "验收报告与结构化问答展示",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 91,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-qa-9021",
      },
    ],
    machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const records = [
    rec(1, 0, "user", {
      control: "prompt",
      origin: { kind: "user", source: "owner" },
      text: "请完成验收并等我确认。",
    }),
    rec(2, 1_000, "assistant", {
      text: "验收报告已附上，等待你确认。",
    }),
    rec(3, 2_000, "user", {
      clientMessageId: "question-answer-req-structured-1",
      origin: { kind: "user", source: "owner" },
      questionAnswer: {
        requestId: "req-structured-1",
        source: "worker",
        items: [
          {
            header: "样式确认",
            question: "请确认截图里的按钮间距是否合适？",
            answerText: "间距合适，可以继续。",
            attachments: [IMG_STRUCTURED],
          },
        ],
      },
      text: [
        "The owner answered the question that paused this work.",
        "- 样式确认: 请确认截图里的按钮间距是否合适？",
        "  Answer: 间距合适，可以继续。",
        IMG_STRUCTURED,
        "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.",
      ].join("\n"),
    }),
    rec(4, 3_000, "assistant", {
      text: "收到，准备收尾。",
    }),
    rec(5, 4_000, "user", {
      clientMessageId: "question-answer-req-legacy-2",
      origin: { kind: "user", source: "owner" },
      text: LEGACY_TEXT,
    }),
    rec(6, 5_000, "assistant", {
      text: "已收到批准，正在按合并流程推进。",
    }),
    rec(7, 6_000, "user", {
      clientMessageId: "question-answer-req-multi-3",
      origin: { kind: "user", source: "owner" },
      questionAnswer: {
        requestId: "req-multi-3",
        source: "worker",
        items: [
          { header: "主题", question: "是否默认浅色？", answerText: "浅色优先" },
          { header: "范围", question: "是否包含移动端？", answerText: "本次先做桌面端" },
        ],
      },
      text: "The owner answered the question that paused this work.",
    }),
  ];

  const ws = createFakeTeamWs({ teamId: "team-demo" });
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-qa-9021", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/uploads/img-ans-1*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_PREVIEW_1,
      },
      "GET *api/uploads/img-ans-2*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_PREVIEW_2,
      },
      "GET *api/attachments/img-ans-1*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_PREVIEW_1,
      },
      "GET *api/attachments/img-ans-2*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_PREVIEW_2,
      },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-qa-9021/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 7 },
      },
      "GET *api/oar/sessions/oar-qa-9021/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        parts: [],
        open: true,
      } satisfies StubResponse,
    },
  });

  await app.waitUntil(() => app.texts().some((line) => line.includes("已收到批准，正在按合并流程推进")), {
    timeout: 6000,
  });
  await app.wait(450);
  await captureStep(app, "01-worker-qa-default", { holdMs: 2600 });

  if (!isBeforeCapture) {
    const visible = app.texts().join("\n");
    expect(visible).not.toContain("The owner answered the question");
    expect(visible).not.toContain("Use that answer and resume the work");
    expect(visible).not.toContain("Approved PR landing workflow");
    expect(visible).toContain("已回答提问");
    expect(visible).toContain("提问");
    expect(visible).toContain("答复");
    expect(app.shows("message-image-img-ans-1")).toBe(true);
    expect(app.shows("message-image-img-ans-2")).toBe(true);
    expect(visible).not.toContain("preview.svg");
    expect(visible).not.toContain("legacy.svg");
    await captureStep(app, "02-worker-qa-after-hold", { holdMs: 2400 });

    // Exercise collapse -> summary -> re-expand toggle on the first answered receipt.
    await app.press("worker-question-receipt-toggle");
    await app.wait(260);
    expect(app.shows("question-receipt-summary")).toBe(true);
    await captureStep(app, "03-worker-qa-collapsed", { holdMs: 2000 });
    await app.press("worker-question-receipt-toggle");
    await app.wait(260);
    expect(app.texts().join("\n")).toContain("请确认截图里的按钮间距是否合适？");
  } else {
    expect(app.texts().some((line) => line.includes("The owner answered the question"))).toBe(true);
    await captureStep(app, "02-worker-qa-before-hold", { holdMs: 2400 });
  }
});
