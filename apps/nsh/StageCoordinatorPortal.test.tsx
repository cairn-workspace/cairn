import { expect, open, test } from "nsh/test";
import type { StubRequest, StubResponse } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const PAGE_TOKEN = "![billing-export-design.html](attachment:t/page-billing-v2.html)";

const SAMPLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: #fafaf9;
    color: #161618;
    padding: 32px 44px 128px;
    line-height: 1.55;
  }
  .wrap { max-width: 860px; margin: 0 auto; }
  .kicker { font-size: 11px; font-weight: 600; letter-spacing: 0.05em; color: #6b6b6b; margin-bottom: 6px; }
  h1 { font-size: 24px; font-weight: 600; letter-spacing: -0.025em; margin-bottom: 8px; }
  .lead { font-size: 14px; color: #6b6b6b; margin-bottom: 22px; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 18px; }
  .card { background: #ffffff; border: 1px solid #e5e5e4; border-radius: 14px; padding: 16px; }
  .card-title { font-size: 12px; color: #6b6b6b; margin-bottom: 4px; }
  .card-val { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
  .card-sub { font-size: 12px; color: #16a34a; margin-top: 3px; }
  .section { background: #ffffff; border: 1px solid #e5e5e4; border-radius: 14px; padding: 18px 20px; margin-bottom: 14px; }
  .section h2 { font-size: 15px; font-weight: 600; margin-bottom: 6px; }
  .section p { font-size: 13.5px; color: #6b6b6b; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="kicker">CAIRN 产物预览 · billing-export-design.html · v2</div>
    <h1>月度账单导出与对账工作台（改版草案 v2）</h1>
    <p class="lead">支持按结算主体、多币种与发票状态筛选，大文件自动切后台 Worker 异步导出并保留审计摘要。</p>
    <div class="grid">
      <div class="card"><div class="card-title">平均导出耗时</div><div class="card-val">1.8s</div><div class="card-sub">较 v1 缩短 42%</div></div>
      <div class="card"><div class="card-title">自动税率核验率</div><div class="card-val">99.94%</div><div class="card-sub">支持多币种分摊</div></div>
      <div class="card"><div class="card-title">并发队列上限</div><div class="card-val">25 组</div><div class="card-sub">超限时排队等待</div></div>
    </div>
    <div class="section">
      <h2>1. 时间区间与币种筛选条</h2>
      <p>时间区间默认展示最近 30 天，支持按结算主体、币种（USD / CNY / EUR）与发票状态多维过滤。跨年结账场景下可补充「自然季 / 上一财年」快捷胶囊。</p>
    </div>
    <div class="section">
      <h2>2. 异步导出队列与失败重试策略</h2>
      <p>超过 5,000 行明细的账单自动切换异步生成，并在右上角通知栏提示下载链接。支持按异常行号预览并局部重试。</p>
    </div>
  </div>
</body>
</html>`;

const ok = (body: unknown): StubResponse => ({ status: 200, body });

async function snap(
  app: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  name: string,
) {
  await app.screenshot(`${SHOT_DIR}/${name}`).catch(() => {});
}

function makeCoordinatorMessages(extra: unknown[] = []) {
  return [
    {
      id: "m-coord-1",
      role: "user",
      content: "帮我出个月度账单导出工作台 v2 原型，我要放大细看。",
      createdAt: "2026-12-29T03:40:00.000Z",
    },
    {
      id: "m-coord-2",
      role: "assistant",
      content: `已生成月度账单导出工作台 v2 原型（billing-export-design.html）。你可以点击放大阅读，直接通过底部灵动舱告诉我修改意见：\n\n${PAGE_TOKEN}`,
      createdAt: "2026-12-29T03:41:00.000Z",
    },
    ...extra,
  ];
}

async function bootCoordinatorStage() {
  const sentToCoordinator: { content: string; clientMessageId?: string }[] = [];
  const sentToWorker: { sessionId: string; text: string }[] = [];
  const coordMessages = makeCoordinatorMessages();
  const baseBoot = (NETWORK["GET *api/bootstrap"] as StubResponse).body as Record<string, unknown>;

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "coordinator" },
      }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: baseBoot,
      }),
    },
    network: {
      ...NETWORK,
      "GET *api/conversations/coord-1/messages*": () => ok({ messages: coordMessages, activeRun: null }),
      "GET *api/conversations/*/messages*": () => ok({ messages: coordMessages, activeRun: null }),
      "POST *api/conversations/*/messages*": (request: StubRequest) => {
        const body = JSON.parse(String(request.body)) as { content: string; clientMessageId?: string };
        sentToCoordinator.push(body);
        const savedUser = {
          id: `m-user-${sentToCoordinator.length}`,
          role: "user",
          content: body.content,
          clientMessageId: body.clientMessageId,
          createdAt: new Date().toISOString(),
        };
        const savedReply = {
          id: `m-asst-${sentToCoordinator.length}`,
          role: "assistant",
          content: "收到！我会把「自然季 / 上一财年」快捷胶囊补进筛选条并更新 v3。",
          createdAt: new Date().toISOString(),
        };
        coordMessages.push(savedUser, savedReply);
        return ok({ message: savedUser });
      },
      "GET *api/attachments/*": (request: StubRequest) =>
        request.url.endsWith("/artifact")
          ? ok({
              threadId: "chief-main",
              scopeKey: "thread:chief-main",
              fileName: "billing-export-design.html",
              kind: "page",
              versionId: "v2",
              versionSeq: 2,
              versionCount: 2,
            })
          : { status: 200, headers: { "content-type": "text/html" }, body: SAMPLE_HTML },
      "GET *api/teams/*/artifact-notes": () => ok([]),
      "POST *api/oar/sessions/*/input": (request: StubRequest) => {
        const body = JSON.parse(String(request.body)) as { text: string };
        sentToWorker.push({ sessionId: request.url, text: body.text });
        return ok({});
      },
    },
  });

  await app.waitFor("page-card-page-billing-v2");
  await app.press("page-card-page-billing-v2");
  await app.waitFor("right-expand-btn");
  return { app, sentToCoordinator, sentToWorker };
}

test("expanded HTML stage opens bottom capsule, reuses SharedComposerShell, peeks live conversation, sends to Coordinator, and preserves draft on split restore", async () => {
  const { app, sentToCoordinator } = await bootCoordinatorStage();

  // Split mode must not show StageCoordinatorPortal
  expect(app.shows("stage-portal-root")).toBe(false);

  // Expand HTML preview -> bottom ambient capsule appears
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-idle-pill");
  await snap(app, "01-stage-expanded-idle-pill.png");

  // Click idle capsule -> expands approved SharedComposerShell with StageContext chip
  await app.press("stage-portal-open-btn");
  await app.waitFor("stage-portal-composer");
  await app.waitFor("stage-portal-context-chip");
  await app.waitFor("text:billing-export-design.html · v2");
  await snap(app, "02-stage-compose-shared-shell.png");

  // Open rising Peek Sheet -> live Coordinator conversation renders
  await app.press("stage-portal-peek-toggle");
  await app.waitFor("stage-portal-peek-sheet");
  await app.waitFor("text:帮我出个月度账单导出工作台 v2 原型，我要放大细看。");

  // Type and send directly to Coordinator while staying in fullscreen Stage
  await app.type("stage-portal-input", "把筛选条补上自然季快捷胶囊");
  await app.press("stage-portal-send-btn");
  await app.waitUntil(() => sentToCoordinator.length === 1);
  expect(sentToCoordinator[0]!.content).toBe("> billing-export-design.html · v2\n\n把筛选条补上自然季快捷胶囊");
  await app.waitFor("text:把筛选条补上自然季快捷胶囊");
  await snap(app, "03-stage-peek-live-conversation.png");

  // Escape LIFO: Peek -> Compose -> Idle
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("stage-portal-peek-sheet") && app.shows("stage-portal-composer"));
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.shows("stage-portal-idle-pill"));

  // Re-open via Cmd+L, type draft, restore split view -> draft survives in ConversationPane
  await app.keyboard.press("mod+l");
  await app.waitFor("stage-portal-composer");
  await app.type("stage-portal-input", "草稿无缝同步验证");
  await app.press("stage-portal-peek-toggle");
  await app.waitFor("stage-portal-restore-split");
  await app.press("stage-portal-restore-split");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  await app.waitFor("composer-bar");
  await app.waitFor("text:草稿无缝同步验证");
  await snap(app, "04-stage-restore-split-draft-sync.png");
});

test("worker-bound expanded stage defaults to Coordinator and allows switching delivery to Current Task", async () => {
  const sentToCoordinator: string[] = [];
  const sentToWorker: string[] = [];
  const baseBoot = (NETWORK["GET *api/bootstrap"] as StubResponse).body as Record<string, unknown>;

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-merge", projectId: "p1" },
      }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: baseBoot,
      }),
    },
    network: {
      ...NETWORK,
      "GET *api/oar/sessions/*/records*": ok({
        records: [
          {
            sessionId: "oar-t-merge",
            runEpoch: 1,
            oarSeq: 1,
            globalSeq: 1,
            at: "2026-12-29T03:45:00.000Z",
            kind: "assistant",
            payload: { text: `已完成新版页面预览：\n\n${PAGE_TOKEN}` },
          },
        ],
        summary: {},
        latestGlobalSeq: 1,
      }),
      "GET *api/attachments/*": (request: StubRequest) =>
        request.url.endsWith("/artifact")
          ? ok({
              todoId: "t-merge",
              scopeKey: "t-merge",
              fileName: "billing-export-design.html",
              kind: "page",
              versionId: "v2",
              versionSeq: 2,
              versionCount: 2,
            })
          : { status: 200, headers: { "content-type": "text/html" }, body: SAMPLE_HTML },
      "GET *api/teams/*/artifact-notes": () => ok([]),
      "POST *api/conversations/*/messages*": (request: StubRequest) => {
        const body = JSON.parse(String(request.body)) as { content: string };
        sentToCoordinator.push(body.content);
        return ok({ message: { id: "m-coord-new", role: "user", content: body.content, createdAt: new Date().toISOString() } });
      },
      "POST *api/oar/sessions/*/input": (request: StubRequest) => {
        const body = JSON.parse(String(request.body)) as { text: string };
        sentToWorker.push(body.text);
        return ok({});
      },
    },
  });

  await app.waitFor("page-card-page-billing-v2");
  await app.press("page-card-page-billing-v2");
  await app.waitFor("right-expand-btn");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-idle-pill");

  await app.press("stage-portal-open-btn");
  await app.waitFor("stage-portal-target-switch");

  // Default target is Coordinator even when viewing a Worker stage
  await app.type("stage-portal-input", "总管请统筹下这页改版");
  await app.press("stage-portal-send-btn");
  await app.waitUntil(() => sentToCoordinator.length === 1);
  expect(sentToWorker.length).toBe(0);

  // Switch target to Current Task -> sends directly to worker OAR session
  await app.press("stage-portal-target-worker");
  await app.type("stage-portal-input", "顺手把导出按钮间距调大 4px");
  await snap(app, "05-stage-worker-target-switch.png");
  await app.press("stage-portal-send-btn");
  await app.waitUntil(() => sentToWorker.length === 1);
  expect(sentToWorker[0]).toBe("> billing-export-design.html · v2\n\n顺手把导出按钮间距调大 4px");
});
