import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const file = (id: string, label: string) => ({ attachmentId: id, key: `team-demo/${id}.html`, label, ext: "html", mimeType: "text/html" });
const PLAN = file("plan", "上线步骤.html");
const LAYOUT = file("layout", "设置页布局.html");
const DESIGN = file("design", "导出功能方案.html");
const PROOF = file("proof", "验收报告.html");
const REPORT = file("report", "PDF 预览调研.html");

const page = (title: string, rows: [string, string][]) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:15px/1.7 -apple-system,sans-serif;margin:0;padding:24px 28px;color:#1d1d1f;background:#fff}h1{font-size:21px;margin:0 0 6px}p{margin:0 0 16px;color:#555}
table{width:100%;border-collapse:collapse}td{padding:10px 0;border-top:1px solid #e6e6e6;vertical-align:top}td:first-child{width:30%;font-weight:600}</style></head>
<body><h1>${title}</h1><p>先看结论，细节在下面。</p><table>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join("")}</table></body></html>`;

const PAGES: Record<string, string> = {
  plan: page("上线步骤", [["第一步", "备份数据库，约 2 分钟"], ["第二步", "发布服务端，旧客户端不受影响"], ["第三步", "发布客户端，按 10%、50%、100% 放量"], ["第四步", "观察一天，再删掉旧接口"], ["出问题时", "退回上一个版本，数据不丢"]]),
  layout: page("设置页布局", [["单列", "从上往下读，窗口窄时不变形"], ["双列", "一屏放得更多，窄窗口会折行"]]),
  design: page("导出功能：两种做法", [["A. 直接下载", "点一下就存到下载文件夹，改动小，推荐"], ["B. 先预览再下载", "能先看效果，多一个页面要维护"], ["影响", "两种都不改已有数据"]]),
  proof: page("导出按钮已经能用", [["改前", "只能一条一条复制"], ["改后", "点「导出」得到一个文件，1000 条约 2 秒"], ["没测到的", "Windows 上还没试"]]),
  report: page("PDF 预览怎么做", [["系统自带预览", "打开快，不用装东西，推荐"], ["自己渲染", "样式能改，但要多维护一份代码"], ["转成网页", "能划线批注，大文件要等几秒"]]),
};

const card = {
  kind: "ask_user_question",
  requestId: "ask-1",
  status: "pending",
  origin: { kind: "worker", todoId: "t1", title: "整理上线步骤" },
  questions: [
    { header: "步骤", question: "上线步骤这样可以吗？", options: [{ label: "可以", recommended: true }, { label: "先改一下" }], attachments: [PLAN] },
    { header: "布局", question: "设置页用哪种布局？", options: [{ label: "单列", recommended: true }, { label: "双列" }], attachments: [LAYOUT] },
  ],
  answers: null as unknown,
  attachments: [PLAN, LAYOUT],
};

const ask = (title: string, question: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  kind: "ask_user_question",
  requestId: "ask-1",
  status: "pending",
  origin: { kind: "worker", todoId: "t1", title },
  questions: [question],
  answers: null,
  attachments: question.attachments,
  ...more,
});

const planCard = ask("导出功能方案", {
  header: "方案",
  question: "按哪种做？选完我接着在这个任务里做。",
  options: [{ label: "A. 直接下载", recommended: true }, { label: "B. 先预览再下载" }],
  attachments: [DESIGN],
});

const mergeCard = ask(
  "加导出按钮",
  {
    header: "合并",
    question: "导出按钮做好了，合并吗？",
    options: [{ label: "合并", recommended: true }, { label: "继续修改", action: "revise" }],
    attachments: [PROOF],
  },
  { merge: { sessionId: "s1", headSha: "53b6a1998a61247de5017a7a7c03c07b8153d03d", option: "合并", reviseOption: "继续修改" } },
);

function openChat(messages: () => unknown[]) {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 860,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null }],
          coordinatorChief: { threadId: "c1" },
        },
      },
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: messages() } }),
      "GET *api/attachments/*": (request: { url: string }) => ({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: PAGES[Object.keys(PAGES).find((id) => request.url.includes(id)) ?? ""] ?? "",
      }),
      "POST *questions/ask-1/answer": { status: 200, body: { ...card, status: "answered" } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
}

const shot = (app: Awaited<ReturnType<typeof openChat>>, name: string) =>
  app.screenshot(`dist/nsh-screenshots/${name}.png`).catch(() => undefined);

test("a question shows its own page inside the card, enlarges it, and gives the chat back once answered", async () => {
  const app = await openChat(() => [
    { id: "u1", role: "user", content: "整理上线步骤和设置页布局", createdAt: 1000 },
    { id: "ask-1", role: "assistant", content: JSON.stringify(card), createdAt: 3000 },
  ]);
  await app.waitFor("question-panel");
  await app.wait(1500);
  await shot(app, "question-page-1");
  expect(app.shows("id:question-page-block >> page-block-plan")).toBe(true);
  expect(app.shows("id:question-panel >> question-attachment-plan")).toBe(false);

  await app.press("question-next");
  await app.waitFor("id:question-page-block >> page-block-layout");
  await app.wait(1200);
  await shot(app, "question-page-2");
  expect(app.shows("page-block-plan")).toBe(false);

  await app.press("question-prev");
  await app.waitFor("id:question-page-block >> page-block-plan");
  await app.press("page-block-open");
  await app.waitFor("right-panel");
  await app.wait(1500);
  await shot(app, "question-page-large");
  expect(app.shows("page-block-plan")).toBe(false);

  await app.press("stage-portal-compact-btn");
  await app.waitFor("question-option-1");
  await app.press("question-option-1");
  await app.waitFor("text:设置页用哪种布局？");
  await app.press("question-option-1");
  await app.waitFor("text:整理上线步骤和设置页布局");
  await app.wait(900);
  await shot(app, "question-page-answered");
  expect(app.shows("right-panel")).toBe(false);
});

for (const [name, words, asked, id] of [
  ["plan", "导出功能怎么做，先出个方案", planCard, "design"],
  ["merge", "给列表加一个导出按钮", mergeCard, "proof"],
] as const) {
  test(`a ${name} question shows its page inside the card`, async () => {
    const app = await openChat(() => [
      { id: "u1", role: "user", content: words, createdAt: 1000 },
      { id: "ask-1", role: "assistant", content: JSON.stringify(asked), createdAt: 3000 },
    ]);
    await app.waitFor("question-panel");
    await app.wait(1500);
    await shot(app, `mode-${name}`);
    expect(app.shows(`id:question-page-block >> page-block-${id}`)).toBe(true);
  });
}

test("a research result is a short summary with one page and suggested replies", async () => {
  const app = await openChat(() => [
    { id: "u1", role: "user", content: "调研一下 PDF 预览怎么做比较好", createdAt: 1000 },
    {
      id: "s1-r",
      role: "assistant",
      content: `推荐用系统自带的预览：打开快，也不用多维护一份代码。

- 想改样式，才需要自己渲染。
- 想在 PDF 上划线批注，要先转成网页，大文件会等几秒。

![${REPORT.label}](attachment:team-demo/${REPORT.attachmentId}.html)`,
      createdAt: 3000,
    },
    { id: "quick-replies-s1", role: "system", content: JSON.stringify({ kind: "quick_replies", stepId: "s1", replies: ["就用系统自带的预览", "我需要划线批注"] }), createdAt: 3100 },
  ]);
  await app.waitFor("quick-reply-2");
  await app.wait(1800);
  await shot(app, "research-result");
  expect(app.shows(`page-block-${REPORT.attachmentId}`)).toBe(true);
});

test("a page stands under its own reply in a long conversation, after steps, code and tables", async () => {
  const earlier = createRichTimelineFixture({ now: 1_770_000_000_000 }).coordinatorMessages;
  const app = await openChat(() => [
    ...earlier,
    {
      id: "late-r",
      role: "assistant",
      content: `推荐用系统自带的预览。

![${REPORT.label}](attachment:team-demo/${REPORT.attachmentId}.html)`,
      createdAt: 1_770_000_001_000,
    },
  ]);
  const block = `page-block-${REPORT.attachmentId}`;
  await app.waitFor(block);
  await app.wait(1200);
  const reply = app.layout("text:推荐用系统自带的预览。");
  const drawn = app.layout(block);
  expect(reply !== null && drawn !== null && drawn.y > reply.y).toBe(true);
  expect(app.count(block)).toBe(1);
});
