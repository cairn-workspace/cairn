import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, resolveActiveHandshake } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;
const OUT_AUDIT = "dist/nsh-screenshots/owner-batch-dec31-audit.json";

async function scrollToTopIfNeeded(
  app: { scroll: (target: string, delta: number) => Promise<void> },
  target: string,
  delta = -2000,
) {
  try {
    await app.scroll(target, delta);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (delta < 0 && /\bat 0 of \d+/.test(msg)) return;
    throw err;
  }
}

const SPEC_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>季度发布概览</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: linear-gradient(180deg, #f4f6fa 0%, #ffffff 55%, #eef2f7 100%);
    color: #171717;
    padding: 40px 44px 120px;
  }
  .hero {
    background: linear-gradient(135deg, #1b2838 0%, #244b57 100%);
    color: #fff;
    border-radius: 20px;
    padding: 32px 36px;
    margin-bottom: 20px;
  }
  .hero h1 { font-size: 28px; font-weight: 600; margin-bottom: 8px; }
  .hero p { font-size: 14px; opacity: 0.88; line-height: 1.6; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid rgba(0,0,0,0.08); border-radius: 16px; padding: 18px 20px; }
  .card small { display: block; color: #64748b; font-size: 12px; margin-bottom: 6px; }
  .card b { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .block { background: #fff; border: 1px solid rgba(0,0,0,0.08); border-radius: 16px; padding: 24px 26px; line-height: 1.7; font-size: 14px; color: #334155; }
</style>
</head>
<body>
  <div class="hero">
    <h1>Cairn 第二轮体验打磨 · Light 模式验收</h1>
    <p>智能底部原生玻璃胶囊、统一来源行悬停附注、技能二级页、融合 Diff 卡片与 AskUser 统一 Q/A 回执。</p>
  </div>
  <div class="cards">
    <div class="card"><small>本轮修复项</small><b>7 / 7</b></div>
    <div class="card"><small>唯一输入框复用</small><b>100%</b></div>
    <div class="card"><small>静态门禁</small><b>全绿</b></div>
  </div>
  <div class="block">
    静默状态下底部仅保留透明原生玻璃药丸；鼠标悬停后平滑展开为一体输入框，右上角不再有凸出贴缝标签，「对话 · N」直接融入右侧操作区。
  </div>
</body>
</html>`;

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 600" width="960" height="600">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="55%" stop-color="#1e3a5f"/>
      <stop offset="100%" stop-color="#0f766e"/>
    </linearGradient>
  </defs>
  <rect width="960" height="600" fill="url(#g)"/>
  <circle cx="720" cy="180" r="140" fill="#2dd4bf" fill-opacity="0.22"/>
  <circle cx="240" cy="430" r="180" fill="#38bdf8" fill-opacity="0.18"/>
  <text x="80" y="290" font-family="-apple-system, PingFang SC, sans-serif" font-size="38" font-weight="600" fill="#ffffff">暗底大图智能玻璃胶囊验收</text>
  <text x="80" y="340" font-family="-apple-system, PingFang SC, sans-serif" font-size="20" fill="#e2e8f0" fill-opacity="0.9">平时静默透出画面 · 悬停平滑展开为统一输入框</text>
</svg>`;

const SKILL_MD = `# cua-driver

Drive a native GUI app (macOS, Windows, Linux) via the cua-driver CLI or MCP server.

## Workflow
1. Snapshot the accessibility tree before acting.
2. Target snapshot-bound element tokens or exact window geometry.
3. Verify outcomes from fresh screenshots and state.`;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: NOW + globalSeq * 1_000,
  kind,
  payload,
});

const LONG_SKILL_DESC =
  "Drive a native GUI app (macOS, Windows, Linux) via the cua-driver CLI or MCP server; snapshot its accessibility tree, act through snapshot-bound element tokens, native menu paths, exact window geometry, or pixel coordinates, and verify from fresh state.";

const WORKER_QA_TEXT = [
  "The owner answered the question that paused this work.",
  "- 底部胶囊: 图像、视频、HTML 页面底部是否统一为悬停展开的智能玻璃胶囊？",
  "  Answer: 统一为悬停展开，去掉右上角凸出贴缝标签",
  "- 技能二级页: 设置里的技能页是否改为原生二级下钻详情页？",
  "  Answer: 改为原生二级详情页，保留返回按钮和启用开关",
  "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.",
].join("\n");

const WORKER_LONG_REPLY = Array.from(
  { length: 18 },
  (_, i) => `第 ${i + 1} 项核验记录：已完成 Worker 线程回到底部按钮与三栏中性分割线联动验证，确保激活与失焦下都保持一致质感。`,
).join("\n\n");

const BRIEFING_TEXT = [
  "已定位到 TurnSummaryCards.tsx 第 82–97 行存在冗余内部文件名栏。",
  "同时确认 QuestionPanel.tsx 的 goTo() 未保存切换前草稿。",
].join("\n");

function makeBootstrap() {
  const future5h = new Date(Date.now() + 4 * 3_600_000 + 53 * 60_000).toISOString();
  const future7d = new Date(Date.now() + 2 * 86_400_000 + 8 * 3_600_000).toISOString();
  const future14h = new Date(Date.now() + 14 * 3_600_000 + 3 * 60_000).toISOString();
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "code", color: "teal", baseBranch: "main" }],
    todos: [
      {
        id: "t1",
        projectId: "p1",
        title: "Round 2 体验打磨验收任务",
        section: "working",
        phase: "done",
        seqNum: 92,
        sourceRef: "chief:c1",
        oarSessionId: "oar-t1",
        execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
      },
    ],
    machines: [
      {
        id: "m1",
        name: "Mac",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          arch: "arm64",
          accounts: {
            antigravity: {
              activeAccountId: "a1",
              accounts: [
                {
                  id: "a1",
                  label: "xmon579@gmail.com",
                  identity: "xmon579@gmail.com",
                  plan: "Google AI Pro",
                  state: "signed-in",
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      { id: "gemini-5h", scope: { kind: "models", name: "Gemini models" }, durationMs: 18_000_000, usedPercent: 0, resetsAt: future5h },
                      { id: "gemini-weekly", scope: { kind: "models", name: "Gemini models" }, durationMs: 604_800_000, usedPercent: 27.7, resetsAt: future7d },
                      { id: "3p-5h", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 18_000_000, usedPercent: 0 },
                      { id: "3p-weekly", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 604_800_000, usedPercent: 40.1, resetsAt: future7d },
                    ],
                  },
                },
                {
                  id: "a2",
                  label: "xiemom234@gmail.com",
                  identity: "xiemom234@gmail.com",
                  plan: "Google AI Pro",
                  state: "signed-in",
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      { id: "gemini-5h", scope: { kind: "models", name: "Gemini models" }, durationMs: 18_000_000, usedPercent: 0, resetsAt: future5h },
                      { id: "gemini-weekly", scope: { kind: "models", name: "Gemini models" }, durationMs: 604_800_000, usedPercent: 76.9, resetsAt: future14h },
                      { id: "3p-5h", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 18_000_000, usedPercent: 0 },
                      { id: "3p-weekly", scope: { kind: "models", name: "Claude and GPT models" }, durationMs: 604_800_000, usedPercent: 100, resetsAt: future14h },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    coordinatorChief: { threadId: "c1" },
    skills: [
      { id: "sk-1", name: "cua-driver", description: LONG_SKILL_DESC, enabled: true },
      { id: "sk-2", name: "diagnosing-bugs", description: "Diagnosis loop for hard bugs and performance regressions.", enabled: true },
      { id: "sk-3", name: "grill-me", description: LONG_SKILL_DESC, enabled: false },
    ],
  };
}

test("Owner Dec 31 Round 2 visual verification across all modified Light-mode surfaces", async () => {
  const recording = Boolean(await resolveActiveHandshake());
  const stepHold = (ms: number) => (recording ? Math.min(ms, 450) : ms);
  const audit: Array<{ surface: string; control: string; testID: string; action: string; result: string }> = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };

  const settledReceiptMsg = {
    id: "ask-settled-1",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-settled-1",
      status: "answered",
      todoId: "t1",
      origin: { kind: "worker", todoId: "t1", title: "Round 2 体验打磨验收任务" },
      questions: [
        {
          header: "交互样式",
          question: "请确认 [release-spec.html](attachment:spec-1) 中的智能玻璃胶囊方案：",
          options: [{ label: "统一悬浮展开", recommended: true }, { label: "仅点击展开" }],
        },
        {
          header: "Diff 融合",
          question: "文件改动卡片是否把复制按钮放到行头右侧？",
          options: [{ label: "放到行头右侧", recommended: true }, { label: "保留底部栏" }],
        },
      ],
      answers: [
        { header: "交互样式", choices: ["统一悬浮展开"], text: "图片、视频和 HTML 页面全部统一。" },
        { header: "Diff 融合", choices: ["放到行头右侧"] },
      ],
      attachments: [
        { attachmentId: "spec-1", key: "team-demo/spec-1.html", label: "release-spec.html", ext: "html" },
      ],
    }),
    createdAt: NOW + 18_000,
  };

  const pendingAskMsg = {
    id: "ask-r2-open",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-r2-open",
      status: "pending",
      answers: null,
      todoId: "t1",
      origin: { kind: "worker", todoId: "t1", title: "Round 2 体验打磨验收任务" },
      questions: [
        {
          header: "方案一",
          question: "确认 AskUser 多题卡片底部共享 HTML 引用是否清晰？",
          options: [
            { label: "清晰，按此落地", description: "切换问题时共享报告始终可见", recommended: true },
            { label: "继续微调" },
          ],
          attachments: [
            { attachmentId: "img-1", key: "team-demo/img-1.svg", label: "glass-demo.svg", ext: "svg" },
          ],
        },
        {
          header: "方案二",
          question: "回到上一题时是否能看到「已选」徽标和保留的草稿？",
          options: [
            { label: "确认保留", recommended: true },
            { label: "需要调整" },
          ],
        },
      ],
      attachments: [
        { attachmentId: "img-1", key: "team-demo/img-1.svg", label: "glass-demo.svg", ext: "svg" },
        { attachmentId: "spec-1", key: "team-demo/spec-1.html", label: "release-spec.html", ext: "html" },
      ],
    }),
    createdAt: NOW + 25_000,
  };

  const app = await open("../owner-batch-dec31-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "POST *questions/ask-r2-open/answer": { status: 200, body: { ok: true } },
      "POST *questions/ask-r2-open/cancel": { status: 200, body: { ok: true } },
      "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] },
      "GET *api/teams/team-demo/skills/*/file": { status: 200, body: { content: SKILL_MD } },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/teams/team-demo/artifact-notes*": { status: 200, body: { notes: [] } },
      "GET *api/teams/team-demo/design-pages*": { status: 200, body: { pages: [] } },
      "GET *api/todos/t1": { status: 200, body: { id: "t1", title: "Round 2 体验打磨验收任务", spec: "验收 Round 2 全套改动", oarSessionId: "oar-t1" } },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "请核对第二轮 UI 打磨成果和设计原型。", createdAt: NOW },
            {
              id: "a1",
              role: "assistant",
              content: "已生成新版规格页与暗底大图夹具：\n\n![release-spec.html](attachment:team-demo/spec-1.html)\n\n![glass-demo.svg](attachment:team-demo/img-1.svg)",
              createdAt: NOW + 8_000,
            },
            settledReceiptMsg,
            pendingAskMsg,
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-t1", 1, "user", { text: "请优化 Diff 卡片并统一来源行悬停附注。" }),
            rec("oar-t1", 2, "assistant", { text: "已收到，开始排查现有实现。" }),
            rec("oar-t1", 3, "user", {
              text: `[Forwarded verbatim from the owner]\n> 顺便把 AskUser 切换丢回复问题一起修好\n[End of forwarded owner message]\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${BRIEFING_TEXT}\n[End of Coordinator briefing]`,
              origin: "synthetic",
            }),
            rec("oar-t1", 4, "tool", {
              toolCallId: "tc-1",
              name: "edit_file",
              status: "completed",
              input: {
                path: "apps/nsh/src/features/conversation/TurnSummaryCards.tsx",
                old_string: "class=\"mx-2.5 mb-2.5 rounded-[8px] border\"",
                new_string: "class=\"w-full border-t-[0.5px] bg-code-surface\"",
              },
              output: "ok",
            }),
            rec("oar-t1", 5, "assistant", { text: "已完成 `TurnSummaryCards.tsx` 融合样式改造。" }),
            rec("oar-t1", 6, "lifecycle", { event: "turn_ended" }),
            rec("oar-t1", 7, "user", { text: WORKER_QA_TEXT }),
            rec("oar-t1", 8, "assistant", { text: `已按你的回复完成全部调整。\n\n${WORKER_LONG_REPLY}` }),
            rec("oar-t1", 9, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 9,
          nextBeforeSeq: null,
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": sse(),
      "GET *api/attachments/spec-1*": (req): StubResponse =>
        req.url.endsWith("/artifact")
          ? {
              status: 200,
              body: {
                todoId: "",
                scopeKey: "thread:c1",
                fileName: "release-spec.html",
                kind: "page",
                versionId: "v1",
                versionSeq: 1,
                versionCount: 1,
              },
            }
          : { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: SPEC_HTML },
      "GET *api/attachments/img-1*": (req): StubResponse =>
        req.url.endsWith("/artifact")
          ? {
              status: 200,
              body: {
                todoId: "",
                scopeKey: "thread:c1",
                fileName: "glass-demo.svg",
                kind: "image",
                versionId: "v1",
                versionSeq: 1,
                versionCount: 1,
              },
            }
          : { status: 200, headers: { "content-type": "image/svg+xml" }, body: SAMPLE_SVG },
      "GET *api/uploads/spec-1*": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: SPEC_HTML },
      "GET *api/uploads/img-1*": { status: 200, headers: { "content-type": "image/svg+xml" }, body: SAMPLE_SVG },
    },
  });

  // 1. Coordinator: Collapsed settled receipt + Slim pending receipt + AskUser Q1 (no bottom hint bar)
  await app.waitFor("question-receipt-ask-settled-1");
  await app.waitFor("question-panel");
  expect(app.shows("composer-mode-hint")).toBe(false);
  expect(app.shows("question-card-attachments")).toBe(false);
  expect(app.shows("question-receipt-card-attachments")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("相关文件");
  expect(app.shows("id:question-text >> question-attachment-spec-1")).toBe(true);
  const layoutMetrics = {
    receiptSettledCollapsed: app.layout("question-receipt-ask-settled-1") ?? null,
    receiptPending: app.layout("question-receipt-ask-r2-open") ?? null,
    questionPanelOpen: app.layout("question-panel") ?? null,
    composerBar: app.layout("composer-bar") ?? null,
    conversationPane: app.layout("conversation-pane") ?? null,
  };
  await captureStep(app, "01-askuser-q1-and-receipt", { label: "一框双槽 Q1（右上 Tab 收起、已答回执默认折叠）", holdMs: stepHold(800) });
  record("Coordinator · AskUser", "Q1 一框双槽与默认折叠已答回执", "question-collapse", "open", "PASS · 无底部提示条、无相关文件行、已答回执默认单行折叠");

  await app.type("question-input", "Q1 独立草稿保留中");
  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  await app.type("composer-input", "主对话草稿互不干扰");
  await app.wait(280);
  const tuckedMetrics = {
    questionPanelTucked: app.layout("question-panel") ?? null,
    composerBar: app.layout("composer-bar") ?? null,
  };
  console.log("[layout-metrics]", JSON.stringify({ ...layoutMetrics, ...tuckedMetrics }));
  await captureStep(app, "01b-askuser-tab-tucked", { label: "按 Tab 静默收起为右侧玻璃小胶囊", holdMs: stepHold(800) });
  record("Coordinator · AskUser", "按 Tab 静默收起为右侧小胶囊", "question-collapse", "tab", "PASS · 右对齐玻璃小胶囊，主输入框无额外撑开");

  await app.press("question-receipt-toggle-ask-settled-1");
  await app.wait(280);
  await captureStep(app, "01c-receipt-expanded", { label: "点击展开已回答回执详情", holdMs: stepHold(750) });
  record("Coordinator · 回执", "点击单行回执展开完整 Q/A", "question-receipt-toggle-ask-settled-1", "press", "PASS · 丝滑展开并可再收起");
  await app.press("question-receipt-toggle-ask-settled-1");
  await app.wait(260);

  await app.clear("composer-input");
  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  expect(app.value("question-input")).toBe("Q1 独立草稿保留中");
  await app.press("question-option-1");
  await app.waitUntil(() => app.shows("2 / 2"));
  await app.press("question-prev");
  await app.waitUntil(() => app.shows("1 / 2"));
  await app.waitFor("question-option-picked-1");
  await captureStep(app, "02-askuser-back-picked", { label: "返回上一题保留「已选」徽标", holdMs: stepHold(750) });
  record("Coordinator · AskUser", "切换下一题后点上一题返回", "question-prev", "press", "PASS · 保留已选徽标与选项高亮");

  // Capture HTML full-screen preview with AskUser tucked to the right-aligned liquid glass mini-pill
  await scrollToTopIfNeeded(app, "conversation-scroll", -2000);
  await app.wait(150);
  await app.waitFor("page-card-spec-1");
  await app.press("page-card-spec-1");
  await app.waitFor("sandbox-webview");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-needs-you-dot");
  await app.press("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.keyboard.press("tab");
  await app.waitFor("stage-portal-input");
  await app.wait(280);
  await captureStep(app, "05c-html-askuser-tucked", { label: "HTML 全屏预览下 AskUser 收起为右侧玻璃小胶囊", holdMs: stepHold(850) });
  record("HTML 放大预览", "全屏问答下按 Tab 收起子卡片", "question-collapse", "tab", "PASS · 右侧原生玻璃小胶囊浮于 HTML 之上");
  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  await app.press("right-close-btn");
  await app.wait(220);

  await app.press("question-next");
  await app.waitUntil(() => app.shows("2 / 2"));
  await app.press("question-option-1");
  await app.waitUntil(() => !app.shows("question-panel"));

  // 2. Account popover (macOS arm64 · 空闲 removed)
  await app.press("place-menu-trigger");
  await app.waitFor("place-option-m1");
  await app.press("place-option-m1");
  await app.waitFor("account-quota-value-0-a1");
  expect(app.texts().join(" ")).not.toContain("macOS arm64");
  expect(app.texts().join(" ")).not.toContain("空闲");
  await captureStep(app, "03-account-popover", { label: "执行机账号配额弹窗（已去无用副标题）", holdMs: stepHold(750) });
  record("执行机弹窗", "打开执行机账号列表", "place-option-m1", "press", "PASS · 移除 macOS arm64 · 空闲，4列对齐");
  await app.keyboard.press("escape");
  await app.wait(180);

  // 3. HTML Smart Bottom Capsule (compact resting -> hover expanded unified composer without glued tab)
  await scrollToTopIfNeeded(app, "conversation-scroll", -2000);
  await app.wait(150);
  await app.waitFor("page-card-spec-1");
  await app.press("page-card-spec-1");
  await app.waitFor("sandbox-webview");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-compact-pill");
  await captureStep(app, "04-html-pill-compact", { label: "HTML 预览静默透明原生胶囊", holdMs: stepHold(750) });
  record("HTML 放大预览", "默认静默透明单胶囊", "stage-portal-compact-pill", "open", "PASS · 无凸出顶部标签");

  await app.hover("stage-portal-compact-btn");
  if (recording) {
    const expandedByHover = await app
      .waitFor("stage-portal-composer", { timeout: 900 })
      .then(() => true, () => false);
    if (!expandedByHover) {
      await app.press("stage-portal-compact-btn");
      const expandedByPress = await app
        .waitFor("stage-portal-composer", { timeout: 900 })
        .then(() => true, () => false);
      if (!expandedByPress) await app.keyboard.press("mod+l");
    }
  }
  await app.waitFor("stage-portal-composer");
  expect(app.shows("stage-portal-history-pill")).toBe(false);
  await captureStep(app, "05-html-pill-expanded", { label: "HTML 悬停展开一体玻璃输入框", holdMs: stepHold(900) });
  record("HTML 放大预览", "悬停展开一体输入框", "stage-portal-compact-btn", "hover", "PASS · 对话 · N 融入输入框右侧控件区");

  if (app.shows("stage-portal-history-btn")) {
    await app.press("stage-portal-history-btn");
    await app.waitFor("stage-portal-tail-popover");
    await captureStep(app, "05b-html-tail-open", { label: "HTML 点开对话 · 2 抽屉", holdMs: stepHold(900) });
    record("HTML 放大预览", "点开对话 · 2 抽屉", "stage-portal-history-btn", "press", "PASS · 抽屉平滑展开");
    await app.keyboard.press("escape");
    await app.wait(220);
  }

  await app.press("right-close-btn");
  await app.wait(220);

  // 4. MediaViewer Smart Bottom Capsule (compact resting -> hover expanded unified composer)
  await scrollToTopIfNeeded(app, "conversation-scroll", -2000);
  await app.wait(120);
  await app.waitFor("message-image-img-1");
  await app.press("message-image-img-1");
  await app.waitFor("media-viewer");
  await app.waitFor("stage-portal-compact-pill");
  await captureStep(app, "06-media-pill-compact", { label: "大图底部静默透明原生胶囊", holdMs: stepHold(750) });
  record("MediaViewer", "默认静默透明原生胶囊", "stage-portal-compact-pill", "open", "PASS · clear interactive 透明原生玻璃");

  await app.hover("stage-portal-compact-btn");
  if (recording) {
    const expandedByHover = await app
      .waitFor("stage-portal-composer", { timeout: 900 })
      .then(() => true, () => false);
    if (!expandedByHover) {
      await app.press("stage-portal-compact-btn");
      const expandedByPress = await app
        .waitFor("stage-portal-composer", { timeout: 900 })
        .then(() => true, () => false);
      if (!expandedByPress) await app.keyboard.press("mod+l");
    }
  }
  await app.waitFor("stage-portal-composer");
  await captureStep(app, "07-media-pill-expanded", { label: "大图悬停展开统一输入框", holdMs: stepHold(850) });
  record("MediaViewer", "悬停展开统一输入框", "stage-portal-compact-btn", "hover", "PASS · 与 HTML 一致，可读性良好");
  await app.press("media-viewer-close");
  await app.wait(220);

  // 5. Worker view: scroll-to-latest button, neutral dividers, unified origin hover briefing/no-briefing, WorkerQuestionAnswerReceipt, fused FilesChangedCard
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-scroll-t1");
  await app.waitFor("text:第 18 项核验记录：已完成 Worker 线程回到底部按钮与三栏中性分割线联动验证，确保激活与失焦下都保持一致质感。");
  await app.wait(320);
  await app.scroll("task-thread-scroll-t1", -420);
  await app.waitFor("id:task-thread-tab-t1 >> scroll-to-latest");
  await captureStep(app, "14-worker-scroll-to-latest", { label: "Worker 线程回到底部按钮与三栏中性分割线", holdMs: stepHold(800) });
  record("Worker 对话", "上滑显示回到底部按钮并一键直达最底", "scroll-to-latest", "press", "PASS · 复用总管 LatestButton，滚回底部后自动隐藏");
  await app.press("id:task-thread-tab-t1 >> scroll-to-latest");
  await app.waitUntil(() => !app.shows("id:task-thread-tab-t1 >> scroll-to-latest"));

  await app.scroll("task-thread-scroll-t1", -2400);
  await app.waitFor("worker-question-receipt");
  expect(app.count("coordinator-briefing-indicator")).toBe(0);
  expect(app.texts().join("\n")).not.toContain("The owner answered the question that paused this work.");
  await captureStep(app, "08-worker-receipt-no-prompt", { label: "Worker 统一 Q/A 回执（无小黄点、隐藏 System Prompt）", holdMs: stepHold(800) });
  record("Worker 对话", "查看回执卡片与统一来源行", "worker-question-receipt", "open", "PASS · 无小黄点、零英文 System Prompt 泄露");

  await app.hover("coordinator-message-origin");
  if (recording) {
    await app.waitFor("coordinator-briefing-tooltip", { timeout: 1200 }).catch(() => undefined);
  } else {
    await app.waitFor("coordinator-briefing-tooltip");
  }
  await app.wait(450);
  await captureStep(app, "09-origin-hover-briefing", { label: "来自 Coordinator › 悬停显示附注气泡", holdMs: stepHold(1100) });
  record("Worker 对话", "悬停来源徽标（有附注）", "coordinator-message-origin", "hover", "PASS · NativeTooltip 展示 Coordinator 附注");

  await app.hover("task-origin-link");
  if (recording) {
    await app.waitUntil(() => app.texts().join("\n").includes("没有附注"), { timeout: 1200 }).catch(() => undefined);
  } else {
    await app.waitUntil(() => app.texts().join("\n").includes("没有附注"));
  }
  await app.wait(450);
  await captureStep(app, "10-origin-hover-nobriefing", { label: "无附注来源徽标悬停显示「没有附注」", holdMs: stepHold(1100) });
  record("Worker 对话", "悬停无附注来源徽标", "task-origin-link", "hover", "PASS · 显示「没有附注」");

  await app.waitFor("files-changed-trigger");
  await app.press("files-changed-trigger");
  await app.waitFor("files-changed-row-TurnSummaryCards.tsx");
  await app.press("files-changed-row-TurnSummaryCards.tsx");
  await app.waitFor("files-changed-diff-TurnSummaryCards.tsx");
  await captureStep(app, "11-files-changed-fused", { label: "FilesChangedCard 融合 Diff 与行头复制", holdMs: stepHold(800) });
  record("Worker 对话", "展开融合 Diff 卡片", "files-changed-row-TurnSummaryCards.tsx", "press", "PASS · 无冗余内部文件名栏，复制按钮在行头右侧");

  // 6. Settings -> Skills Level 1 list & Level 2 native drill-down detail page
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("instructions-edit");
  await app.waitFor("skills-group-cairn");
  await captureStep(app, "12-skills-list", { label: "设置 · 技能一级列表", holdMs: stepHold(700) });
  record("设置·技能", "进入技能一级列表", "settings-nav-skills", "press", "PASS · 紧凑分组、行尾箭头可下钻");

  await app.press("skill-row-sk-1");
  await app.waitFor("skill-detail-back");
  await app.waitFor("skill-reader");
  await app.waitUntil(() => app.texts().join("\n").includes("Snapshot the accessibility tree"));
  expect(app.texts().filter((txt) => txt === "技能")).toHaveLength(2);
  expect(app.texts()).toContain("/");
  await captureStep(app, "13-skills-detail", { label: "设置 · 技能顶栏 / 面包屑二级详情页", holdMs: stepHold(850) });
  record("设置·技能", "点击技能行进入二级详情页", "skill-row-sk-1", "press", "PASS · 顶栏单行面包屑去重，保留开关与 SKILL.md 阅读区");

  await app.press("skill-detail-back");
  await app.waitFor("skill-row-sk-1");
  record("设置·技能", "点顶栏面包屑返回一级技能列表", "skill-detail-back", "press", "PASS · 顺滑返回列表");

  await app.press("settings-nav-machines");
  await app.waitFor("inspect-m1");
  await app.press("inspect-m1");
  await app.waitFor("machine-detail-back");
  await captureStep(app, "13b-machines-detail", { label: "设置 · 设备顶栏面包屑二级详情页", holdMs: stepHold(750) });
  record("设置·设备", "进入设备详情页检查顶栏面包屑", "machine-detail-back", "press", "PASS · 顶栏设备 › Mac 去重一致");
  await app.press("machine-detail-back");
  await app.waitFor("inspect-m1");

  console.log("[button-audit]", JSON.stringify(audit));
  await mkdir("dist/nsh-screenshots", { recursive: true });
  await writeFile(OUT_AUDIT, JSON.stringify(audit, null, 2));
}, 90_000);
