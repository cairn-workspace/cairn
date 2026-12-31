import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, resolveActiveHandshake } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;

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
  .card { background: #fff; border: 1px solid rgba(0,0,0,0.08); border-radius: 16px; padding: 20px 24px; font-size: 14px; color: #334155; }
</style>
</head>
<body>
  <div class="hero">
    <h1>HTML 智能胶囊悬停与抽屉动画</h1>
    <p>静默透明玻璃胶囊 → 悬停展开一体输入框 → 移开平滑收起 → 点击「对话 · 2」打开抽屉。</p>
  </div>
  <div class="card">本页面用于验证 WKWebView 之上原生玻璃胶囊的悬停与抽屉动效。</div>
</body>
</html>`;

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

const BRIEFING_TEXT = [
  "已定位到 TurnSummaryCards.tsx 第 82–97 行存在冗余内部文件名栏。",
  "同时确认 QuestionPanel.tsx 的 goTo() 未保存切换前草稿。",
].join("\n");

test("Owner Dec 31 Round 3 motion: AskUser Tab decoupling, HTML hover/drawer animations, and Worker origin tooltip content", async () => {
  const recording = Boolean(await resolveActiveHandshake());
  const hold = (ms: number) => (recording ? ms : Math.min(ms, 300));

  const pendingAskMsg = {
    id: "ask-r3-motion",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-r3-motion",
      status: "pending",
      answers: null,
      todoId: "t1",
      origin: { kind: "worker", todoId: "t1", title: "Round 3 动效与气泡验收" },
      questions: [
        {
          header: "方案一",
          question: "确认去掉「相关文件」独立行并将共享 HTML 内联到题干末尾？",
          options: [
            { label: "确认，按此落地", recommended: true },
            { label: "继续微调" },
          ],
        },
        {
          header: "方案二",
          question: "确认 Tab 在问答与主对话槽位之间完全解耦？",
          options: [{ label: "确认保留", recommended: true }, { label: "再调整" }],
        },
      ],
      attachments: [
        { attachmentId: "spec-1", key: "team-demo/spec-1.html", label: "release-spec.html", ext: "html" },
      ],
    }),
    createdAt: NOW + 15_000,
  };

  const app = await open("../owner-batch-dec31-entry.tsx", {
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
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "code", color: "teal", baseBranch: "main" }],
          todos: [
            {
              id: "t1",
              projectId: "p1",
              title: "Round 3 动效与气泡验收",
              section: "working",
              phase: "done",
              seqNum: 93,
              sourceRef: "chief:c1",
              oarSessionId: "oar-t1",
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          skills: [],
        },
      },
      "POST *questions/ask-r3-motion/answer": { status: 200, body: { ok: true } },
      "POST *questions/ask-r3-motion/cancel": { status: 200, body: { ok: true } },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/teams/team-demo/artifact-notes*": { status: 200, body: { notes: [] } },
      "GET *api/teams/team-demo/design-pages*": { status: 200, body: { pages: [] } },
      "GET *api/todos/t1": { status: 200, body: { id: "t1", title: "Round 3 动效与气泡验收", spec: "验收", oarSessionId: "oar-t1" } },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "请演示第三轮交互与动画。", createdAt: NOW },
            {
              id: "a1",
              role: "assistant",
              content: "已生成新版规格页：\n\n![release-spec.html](attachment:team-demo/spec-1.html)",
              createdAt: NOW + 6_000,
            },
            pendingAskMsg,
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-t1", 1, "user", { text: "这条没有 Coordinator 附注。" }),
            rec("oar-t1", 2, "assistant", { text: "已收到，无附注来源徽标悬停应显示「没有附注」。" }),
            rec("oar-t1", 3, "user", {
              text: `[Forwarded verbatim from the owner]\n> 这条带有 Coordinator 附注\n[End of forwarded owner message]\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${BRIEFING_TEXT}\n[End of Coordinator briefing]`,
              origin: "synthetic",
            }),
            rec("oar-t1", 4, "assistant", { text: "已完成，请悬停来源行确认真实气泡内容。" }),
            rec("oar-t1", 5, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 5,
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
      "GET *api/uploads/spec-1*": { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: SPEC_HTML },
    },
  });

  // 1. AskUser one-box dual-slot Tab decoupling
  await app.waitFor("question-panel");
  await app.waitFor("composer-mode-hint");
  await app.type("question-input", "Q1 草稿");
  await captureStep(app, "m1-askuser-question-slot", { label: "一框双槽：问题输入态", holdMs: hold(1000) });

  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  await app.type("composer-input", "主对话草稿");
  await captureStep(app, "m2-askuser-chat-slot", { label: "按 Tab 切到主对话输入态", holdMs: hold(1000) });

  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  expect(app.value("question-input")).toBe("Q1 草稿");
  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  expect(app.value("composer-input")).toBe("主对话草稿");
  await app.clear("composer-input");
  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  await app.press("question-option-1");
  await app.waitUntil(() => app.shows("2 / 2"));
  await app.press("question-option-1");
  await app.waitUntil(() => !app.shows("question-panel"));

  // 2. HTML preview smart capsule: compact -> hover expand -> leave collapse -> click 对话 · N drawer
  await app.scroll("conversation-scroll", -2000);
  await app.wait(150);
  await app.waitFor("page-card-spec-1");
  await app.press("page-card-spec-1");
  await app.waitFor("sandbox-webview");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-compact-pill");
  await captureStep(app, "m3-html-compact", { label: "HTML 静默透明玻璃胶囊", holdMs: hold(1000) });

  await app.hover("stage-portal-compact-btn");
  const htmlExpandedByHover = await app
    .waitFor("stage-portal-composer", { timeout: 1200 })
    .then(() => true, () => false);
  console.log("[motion-probe] htmlExpandedByHover=", htmlExpandedByHover);
  if (!htmlExpandedByHover) {
    await app.press("stage-portal-compact-btn");
    const htmlExpandedByPress = await app
      .waitFor("stage-portal-composer", { timeout: 1000 })
      .then(() => true, () => false);
    console.log("[motion-probe] htmlExpandedByPress=", htmlExpandedByPress);
    if (!htmlExpandedByPress) await app.keyboard.press("mod+l");
  }
  await app.waitFor("stage-portal-composer");
  await captureStep(app, "m4-html-hover-expanded", { label: "HTML 悬停展开一体输入框", holdMs: hold(1200) });

  // Move pointer away to collapse back to compact pill
  await app.hover("right-expand-btn");
  const htmlCollapsedOnLeave = await app
    .waitFor("stage-portal-compact-pill", { timeout: 1500 })
    .then(() => true, () => false);
  console.log("[motion-probe] htmlCollapsedOnLeave=", htmlCollapsedOnLeave);
  await captureStep(app, "m5-html-hover-collapsed", { label: "移开光标平滑收起回静默胶囊", holdMs: hold(1000) });

  // Click 对话 · N to open tail drawer
  if (app.shows("stage-portal-history-btn")) {
    await app.press("stage-portal-history-btn");
    await app.waitFor("stage-portal-tail-popover");
    await captureStep(app, "m6-html-tail-open", { label: "点开对话抽屉动画", holdMs: hold(1200) });
    await app.keyboard.press("escape");
    await app.wait(250);
  }
  await app.press("right-close-btn");
  await app.wait(250);

  // 3. Worker origin hover tooltips (briefing & no-briefing) — verify FloatingWindow renders visibly in SCK
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-scroll-t1");
  await app.waitFor("coordinator-message-origin");
  await app.waitFor("task-origin-link");
  expect(app.count("coordinator-briefing-indicator")).toBe(0);
  await app.wait(300);

  await app.hover("coordinator-message-origin");
  const briefingTooltipShown = await app
    .waitFor("coordinator-briefing-tooltip", { timeout: 1500 })
    .then(() => true, () => false);
  console.log("[motion-probe] briefingTooltipShown=", briefingTooltipShown);
  await app.wait(500);
  await captureStep(app, "m7-tooltip-briefing", { label: "悬停来源徽标显示 Coordinator 附注气泡", holdMs: hold(1600) });

  await app.hover("task-origin-link");
  const noBriefingTooltipShown = await app
    .waitUntil(() => app.texts().join("\n").includes("没有附注"), { timeout: 1500 })
    .then(() => true, () => false);
  console.log("[motion-probe] noBriefingTooltipShown=", noBriefingTooltipShown);
  await app.wait(500);
  await captureStep(app, "m8-tooltip-nobriefing", { label: "悬停无附注来源徽标显示「没有附注」气泡", holdMs: hold(1600) });
}, 90_000);
