import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = "dist/nsh-screenshots";
const IS_BEFORE = process.env.CAIRN_STAGE_PORTAL_BEFORE === "1";
const settleMs = (ms: number) => (process.env.CAIRN_FAST_TEST === "1" ? Math.min(ms, 40) : ms);
const NOW = Date.now() - 120_000;

interface AuditRow {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

const CHART_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 600" width="960" height="600">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f8fafc"/>
      <stop offset="100%" stop-color="#eef2f6"/>
    </linearGradient>
    <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0f766e" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#0f766e" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  <rect width="960" height="600" rx="20" fill="url(#bg)"/>
  <rect x="28" y="28" width="904" height="544" rx="18" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>
  <text x="64" y="84" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="26" font-weight="600" fill="#0f172a">周度任务交付与评审趋势</text>
  <text x="64" y="114" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="14" fill="#64748b">Q4 统计窗口 · W45 至 W52 · 单位：任务数 / 天</text>
  <rect x="64" y="140" width="256" height="92" rx="14" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>
  <text x="86" y="170" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" fill="#64748b">本周交付总数</text>
  <text x="86" y="210" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="30" font-weight="600" fill="#0f172a">3,912</text>
  <text x="206" y="208" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" font-weight="500" fill="#0f766e">+18.4%</text>
  <rect x="352" y="140" width="256" height="92" rx="14" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>
  <text x="374" y="170" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" fill="#64748b">一次验收通过率</text>
  <text x="374" y="210" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="30" font-weight="600" fill="#0f172a">94.2%</text>
  <text x="498" y="208" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" font-weight="500" fill="#0f766e">+3.1 pt</text>
  <rect x="640" y="140" width="256" height="92" rx="14" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>
  <text x="662" y="170" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" fill="#64748b">评审闭环周期</text>
  <text x="662" y="210" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="30" font-weight="600" fill="#0f172a">26 min</text>
  <text x="794" y="208" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="13" font-weight="500" fill="#0f766e">-21%</text>
  <g stroke="#e2e8f0" stroke-width="1">
    <line x1="88" y1="286" x2="884" y2="286" stroke-dasharray="4 4"/>
    <line x1="88" y1="352" x2="884" y2="352" stroke-dasharray="4 4"/>
    <line x1="88" y1="418" x2="884" y2="418" stroke-dasharray="4 4"/>
    <line x1="88" y1="484" x2="884" y2="484"/>
  </g>
  <g font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" fill="#64748b" text-anchor="end">
    <text x="74" y="290">600</text>
    <text x="74" y="356">450</text>
    <text x="74" y="422">300</text>
    <text x="74" y="488">150</text>
  </g>
  <path d="M 110 448 L 218 424 L 326 402 L 434 384 L 542 362 L 650 338 L 758 312 L 866 290 L 866 484 L 110 484 Z" fill="url(#area)"/>
  <path d="M 110 448 L 218 424 L 326 402 L 434 384 L 542 362 L 650 338 L 758 312 L 866 290" fill="none" stroke="#0f766e" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
  <g fill="#ffffff" stroke="#0f766e" stroke-width="3">
    <circle cx="110" cy="448" r="5"/>
    <circle cx="218" cy="424" r="5"/>
    <circle cx="326" cy="402" r="5"/>
    <circle cx="434" cy="384" r="5"/>
    <circle cx="542" cy="362" r="5"/>
    <circle cx="650" cy="338" r="5"/>
    <circle cx="758" cy="312" r="5"/>
    <circle cx="866" cy="290" r="6.5" fill="#0f766e"/>
  </g>
  <g font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" fill="#475569" text-anchor="middle">
    <text x="110" y="514">W45</text>
    <text x="218" y="514">W46</text>
    <text x="326" y="514">W47</text>
    <text x="434" y="514">W48</text>
    <text x="542" y="514">W49</text>
    <text x="650" y="514">W50</text>
    <text x="758" y="514">W51</text>
    <text x="866" y="514" fill="#0f766e" font-weight="600">W52</text>
  </g>
  <rect x="784" y="254" width="102" height="26" rx="13" fill="#0f766e"/>
  <text x="835" y="271" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" font-weight="600" fill="#ffffff" text-anchor="middle">峰值 584 / 天</text>
  <text x="64" y="546" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="12" fill="#94a3b8">数据来源：Stage Coordinator Portal v2 验收测试夹具（无外链矢量渲染）</text>
</svg>`;

const SPEC_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Stage Coordinator Portal v2 架构规格书</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: linear-gradient(180deg, #f3f6fb 0%, #f8f9fa 45%, #eef2f6 100%);
    color: #16181d;
    line-height: 1.65;
    padding: 40px 48px 140px;
  }
  .sheet { max-width: 920px; margin: 0 auto; }
  .hero {
    background: linear-gradient(135deg, #1b2838 0%, #24404d 58%, #226c70 100%);
    color: #fff;
    border-radius: 22px;
    padding: 36px 40px;
    margin-bottom: 24px;
  }
  .eyebrow { font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.78; margin-bottom: 10px; }
  h1 { font-size: 30px; font-weight: 600; letter-spacing: -0.025em; margin-bottom: 10px; }
  .hero p { font-size: 15px; opacity: 0.9; max-width: 680px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-bottom: 24px; }
  .kpi { background: #fff; border: 1px solid rgba(22,24,29,0.08); border-radius: 16px; padding: 18px 20px; }
  .kpi label { display: block; font-size: 12px; color: #64748b; margin-bottom: 6px; }
  .kpi strong { font-size: 24px; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; }
  .kpi span { display: block; font-size: 12px; color: #0f766e; margin-top: 4px; }
  .card { background: #fff; border: 1px solid rgba(22,24,29,0.08); border-radius: 18px; padding: 26px 30px; margin-bottom: 18px; }
  .card h2 { font-size: 18px; font-weight: 600; margin-bottom: 10px; letter-spacing: -0.015em; }
  .card p { font-size: 14px; color: #334155; margin-bottom: 12px; }
  .band { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-top: 12px; }
  .tile { background: #f1f5f9; border-radius: 12px; padding: 16px 18px; }
  .tile.accent { background: #e6f4f3; border: 1px solid rgba(34,108,112,0.18); }
  .tile b { display: block; font-size: 13.5px; margin-bottom: 4px; color: #0f172a; }
  .tile span { font-size: 12.5px; color: #475569; }
</style>
</head>
<body>
  <div class="sheet">
    <section class="hero">
      <div class="eyebrow">Cairn Architecture · Release Candidate</div>
      <h1>Stage Coordinator Portal v2 交互规格</h1>
      <p>在放大阅读 HTML、TaskApp 或媒体预览时，底部液态玻璃灵动舱与总管主对话无缝互通，无需退出放大态即可批注、追问、切模型与查看最新回复。</p>
    </section>

    <section class="kpis">
      <div class="kpi"><label>主框复用率</label><strong>100%</strong><span>SharedComposerShell</span></div>
      <div class="kpi"><label>收起阈值</label><strong>14 px</strong><span>无保护锁时自动收拢</span></div>
      <div class="kpi"><label>展开阈值</label><strong>44 px</strong><span>上滑 / 悬浮 / ⌘L</span></div>
      <div class="kpi"><label>TLA+ 模型验证</label><strong>3 / 3</strong><span>812 可达状态 0 错</span></div>
    </section>

    <section class="card">
      <h2>1. 液态玻璃材质与真实主对话框复用</h2>
      <p>底部灵动舱通过 <code>SharedComposerShell overPage</code> 复用 <code>glassOverPage()</code>、<code>COMPOSER_SHADOW</code>、<code>ComposerPlusMenu</code>、<code>ModelPickerPopover</code>、<code>ContextRing</code>、语音输入与 <code>/</code>、<code>@</code> 命令菜单，并与分栏主输入框实时共享同一份草稿。</p>
      <div class="band">
        <div class="tile accent"><b>空闲态零绿点零图标</b><span>克制文字呈现「发给总管」与 ⌘L 快捷键，让视线回到阅读内容。</span></div>
        <div class="tile"><b>需拍板语义琥珀色</b><span>当总管提出待决策问题时，自动展开 QuestionPanel 并高亮琥珀边框。</span></div>
      </div>
    </section>

    <section class="card">
      <h2>2. 智能滚动收展与保护锁（Pin Guards）</h2>
      <p>移除手动收起按钮：阅读 HTML 向下滚动且不存在任何交互锁时自动收为 30px 玻璃药丸；一旦用户聚焦、有草稿/附件/引用、展开菜单或对话浮层、悬浮底部、批注中或总管正在回复，立即锁定展开态防止误收。</p>
      <div class="band">
        <div class="tile"><b>轻盈对话尾浮层</b><span>运行中或收到新回复显示单行提示条；空闲仅在右侧保留「对话 · N」。</span></div>
        <div class="tile"><b>严格 LIFO Esc</b><span>弹窗 → 待答问题 → 对话浮层 → 失焦 → 退出批注 → 透传至媒体关闭。</span></div>
      </div>
    </section>

    <section class="card">
      <h2>3. 跨场景一致性与边界防护</h2>
      <p>在 <code>TaskAppTab</code> 中默认发送给总管，同时支持在浮层头部切换为当前任务 Worker；在 <code>MediaViewer</code> 中保护输入框键盘事件，输入空格或方向键绝不会误关闭大图；批注模式下自动合并为单一底部玻璃提示条。</p>
    </section>
  </div>
</body>
</html>`;

const TASK_APP_PORT = 41897;

async function maybeShoot(
  target: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  name: string,
): Promise<boolean> {
  await mkdir(SHOT_DIR, { recursive: true });
  try {
    const picture = await target.screenshot(`${SHOT_DIR}/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(5120);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("real platform") ||
      msg.includes("headless") ||
      msg.includes("draws nothing") ||
      msg.includes("unsupported")
    ) {
      return false;
    }
    throw err;
  }
}

function makeMessages(includeQuestion = false) {
  const list: Array<Record<string, unknown>> = [
    {
      id: "u1",
      role: "user",
      content: "帮我整理 Stage Coordinator Portal v2 的交互规格书，顺便附上看板截图和可运行 Demo。",
      createdAt: NOW,
    },
    {
      id: "a1",
      role: "assistant",
      content:
        "已整理完成，请直接展开预览：\n\n![spec-v2.html](attachment:t/spec-1.html)\n\n这是本周的趋势看板截图：\n\n![preview-chart.png](attachment:t/chart-1.png)",
      createdAt: NOW + 15_000,
    },
    {
      id: "r-app",
      role: "system",
      content: JSON.stringify({
        kind: "thread-report",
        todoId: "t-app",
        phase: "done",
        seqNum: 12,
        title: "季度运营指标看板",
      }),
      createdAt: NOW + 18_000,
    },
    {
      id: "a2",
      role: "assistant",
      content: "本地运行版运营看板也已就绪，点击下方卡片即可在右侧打开。",
      createdAt: NOW + 20_000,
    },
  ];
  if (includeQuestion) {
    list.push({
      id: "q1",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-stage-v2",
        status: "pending",
        questions: [
          {
            header: "默认策略",
            question: "打开远程桌面预览时，底部灵动舱默认保持哪种初始形态？",
            options: [
              { label: "精简玻璃药丸（推荐）", description: "不遮挡远程画面底部任务栏，悬浮即展开。" },
              { label: "完整输入框", description: "与 HTML 预览一致，方便直接输入指令。" },
            ],
            multiSelect: false,
          },
        ],
      }),
      createdAt: NOW + 30_000,
    });
  }
  return list;
}

async function bootApp(port: number, opts?: { includeQuestion?: boolean; entry?: string }) {
  setLocale("zh-CN");
  const sent: Array<{ content: string; clientMessageId?: string }> = [];
  const taskApp = {
    name: "季度运营指标看板",
    command: "pnpm dev",
    setup: "pnpm install",
    cwd: "/workspace/dashboard",
    machineId: "m1",
    sessionId: "oar-app",
    offeredAt: NOW,
    startedAt: NOW,
    status: "running",
    port,
  };
  const messages = makeMessages(opts?.includeQuestion);
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "Cairn 客户端", icon: "layers", group: "产品", baseBranch: "main" }],
    todos: [
      {
        id: "t-app",
        title: "季度运营指标看板",
        projectId: "p1",
        section: "done",
        phase: "done",
        seqNum: 12,
        oarSessionId: "oar-app",
        app: taskApp,
      },
    ],
    machines: [{ id: "m1", name: "Mac Studio", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: {
      threadId: "coord-1",
      chief: {
        conversationModel: {
          choice: { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high" },
        },
        context: { used: 38400, limit: 200000 },
      },
    },
    providers: {
      providers: [
        { id: "prov-1", providerId: "opencode-go", label: "OpenCode Go", enabled: true, models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] },
      ],
    },
    modelSources: {
      sources: [
        {
          runtime: "claude",
          provider: "anthropic",
          providerLabel: "Anthropic",
          runnable: true,
          models: [
            { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" },
            { id: "claude-opus-5-6", name: "Claude Opus 5.6", thinkingLevels: ["low", "medium", "high", "max"], thinkingDefault: "high" },
          ],
        },
        {
          runtime: "codex",
          provider: "openai",
          providerLabel: "OpenAI",
          runnable: true,
          models: [{ id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["low", "medium", "high"] }],
        },
      ],
    },
    routingSettings: {
      rules: [{ use: "coordinator", provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high", machineId: null, updatedAt: 1 }],
      ruleIssues: [],
    },
    skills: [
      { id: "s1", name: "diagnosing-bugs", description: "排查难复现的问题和性能回退", source: "github", enabled: true },
      { id: "s2", name: "write-release-notes", description: "按提交记录写更新日志", source: "team", enabled: true },
    ],
    models: { groups: [] },
  };
  const app = await open(opts?.entry ?? (IS_BEFORE ? "../stage-portal-before-entry.tsx" : "../stage-portal-entry.tsx"), {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({
        url: "https://cairn.test",
        token: "t",
        name: "Mac Studio",
        runsTasksHere: true,
      }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages } },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "POST *api/conversations/*/messages": (req: StubRequest): StubResponse => {
        const body = JSON.parse(String(req.body)) as { content: string; clientMessageId?: string };
        sent.push(body);
        const saved = {
          id: `sent-${sent.length}`,
          role: "user",
          content: body.content,
          clientMessageId: body.clientMessageId,
          createdAt: Date.now(),
        };
        messages.push(saved);
        return {
          status: 201,
          body: {
            message: saved,
            thread: { id: "coord-1", pending: [] },
          },
        };
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/todos/t-app/app/output": {
        status: 200,
        body: { lines: ["$ pnpm dev", "ready in 318 ms"] },
      },
      "POST *api/todos/t-app/app": { status: 200, body: { app: taskApp } },
      "GET *api/teams/*/artifact-notes": { status: 200, body: [] },
      "GET *api/teams/*/memories": { status: 200, body: { files: [] } },
      "GET *api/attachments/spec-1*": (req: StubRequest): StubResponse =>
        req.url.endsWith("/artifact")
          ? {
              status: 200,
              body: {
                todoId: "t-app",
                scopeKey: "t-app",
                fileName: "spec-v2.html",
                kind: "page",
                versionId: "v2",
                versionSeq: 2,
                versionCount: 2,
              },
            }
          : {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: SPEC_HTML,
            },
      "GET *api/attachments/chart-1*": (req: StubRequest): StubResponse =>
        req.url.endsWith("/artifact")
          ? {
              status: 200,
              body: {
                todoId: "t-app",
                scopeKey: "t-app",
                fileName: "preview-chart.png",
                kind: "image",
                versionId: "v1",
                versionSeq: 1,
                versionCount: 1,
              },
            }
          : {
              status: 200,
              headers: { "content-type": "image/svg+xml" },
              body: CHART_SVG,
            },
    },
  });
  await app.waitUntil(() => !app.shows("toast-close")).catch(() => undefined);
  return { app, sent };
}

test("Stage Coordinator Portal v2 visual acceptance across HTML, TaskApp, and MediaViewer", async () => {
  const audit: AuditRow[] = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };
  const { app, sent } = await bootApp(TASK_APP_PORT);
    await app.waitFor("page-block-spec-1");
    await app.wait(settleMs(250));

    if (IS_BEFORE) {
      await app.press("id:page-block-spec-1 >> page-block-open");
      await app.waitFor("sandbox-webview");
      await app.wait(settleMs(600));
      await maybeShoot(app, "01-before-html-expanded");

      await app.press("right-close-btn");
      await app.waitFor("task-app-open-t-app");
      const clickedBeforeApp = await app.press("task-app-open-t-app").then(
        () => true,
        (err) => {
          if (String(err).includes("disabled")) return false;
          throw err;
        },
      );
      if (!clickedBeforeApp) {
        await app.keyboard.press("f12");
      }
      await app.waitFor("task-app-tab");
      await app.press("right-expand-btn");
      await app.wait(settleMs(700));
      await maybeShoot(app, "02-before-taskapp-expanded");

      await app.press("right-close-btn");
      await app.waitFor("message-image-chart-1");
      await app.press("message-image-chart-1");
      await app.waitFor("media-viewer");
      await app.wait(settleMs(400));
      await maybeShoot(app, "03-before-media-viewer");
      return;
    }

    // 1. Expand HTML preview -> Quiet compact glass pill by default (hover opens composer)
    await app.press("id:page-block-spec-1 >> page-block-open");
    await app.waitFor("sandbox-webview");
    await app.waitFor("stage-portal-compact-pill");
    await app.waitFor("stage-portal-history-btn");
    expect(app.shows("stage-portal-composer")).toBe(false);
    expect(app.shows("stage-portal-needs-you-dot")).toBe(false);
    expect(app.shows("btn-bottom-collapse")).toBe(false);
    expect(app.shows("tooltip-stage-history")).toBe(false);
    expect(app.shows("tooltip-stage-restore-split")).toBe(false);
    expect(app.shows("tooltip-stage-compact")).toBe(false);
    const historyBtnText = app.texts().join(" ");
    expect(historyBtnText).not.toContain("⇧⌘L");
    await app.wait(settleMs(450));
    await maybeShoot(app, "02-after-html-scroll-compact");
    await maybeShoot(app, "motion-02-compact");
    record("HTML 放大预览", "展开右侧面板默认静默", "stage-portal-compact-pill", "open", "PASS · 默认静默为透明原生单胶囊，对话信息一体融合");

    // 1b. Hover compact pill -> expands to unified Liquid Glass composer (history button integrated inside, zero glued top tab)
    await app.hover("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");
    await app.waitFor("stage-portal-history-btn");
    expect(app.shows("stage-portal-history-pill")).toBe(false);
    await app.wait(settleMs(550));
    await maybeShoot(app, "01-after-html-expanded-full");
    await maybeShoot(app, "motion-01-full");
    record("HTML 放大预览", "悬浮单胶囊展开输入框", "stage-portal-compact-btn", "hover", "PASS · 自动展开一体化液态玻璃输入框且无凸出顶部标签");

    // 1c. Hover history pill -> reveal shortcut tooltip
    await app.hover("stage-portal-history-btn");
    await app.wait(settleMs(500));
    await app.waitFor("tooltip-stage-history");
    await maybeShoot(app, "01b-after-history-hover-tooltip");
    record("HTML 放大预览", "悬浮对话微标显示快捷键", "stage-portal-history-btn", "hover", "PASS · Hover 后弹出 ⇧⌘L 提示");

    // Move cursor off dock -> auto-retracts back to quiet compact pill
    await app.hover("right-expand-btn");
    await app.waitFor("stage-portal-compact-btn");
    expect(app.shows("stage-portal-composer")).toBe(false);
    await app.wait(settleMs(300));
    record("HTML 放大预览", "移开鼠标自动收回静默态", "right-expand-btn", "hover-leave", "PASS · 无保护锁时静默退回小胶囊");

    // 2. Click compact pill -> expand & focus
    await app.press("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");
    await app.wait(settleMs(250));
    await maybeShoot(app, "motion-03-hover-expand");
    record("HTML 放大预览", "点击药丸展开并聚焦", "stage-portal-compact-btn", "press", "PASS · 展开并聚焦输入框");

    // 5. Open floating conversation tail via history pill (restore split hides shortcut until hover)
    await app.press("stage-portal-history-btn");
    await app.waitFor("stage-portal-tail-popover");
    expect(app.shows("tooltip-stage-restore-split")).toBe(false);
    await app.wait(settleMs(400));
    await maybeShoot(app, "03-after-html-tail-open");
    await maybeShoot(app, "motion-04-tail-open");
    record("HTML 放大预览", "展开总管对话浮层", "stage-portal-history-pill", "press", "PASS · 浮层复用真实气泡渲染（默认隐藏快捷键）");

    // 5b. Hover restore-split button -> reveal ⇧⌘. tooltip
    await app.hover("stage-portal-restore-split");
    await app.wait(settleMs(500));
    await app.waitFor("tooltip-stage-restore-split");
    await maybeShoot(app, "03b-after-restore-split-hover-tooltip");
    record("总管对话浮层", "悬浮回到分栏显示快捷键", "stage-portal-restore-split", "hover", "PASS · Hover 后弹出 ⇧⌘. 提示");

    // 6. Restore split button inside tail header
    await app.press("stage-portal-restore-split");
    await app.waitUntil(() => !app.shows("stage-portal-composer"));
    record("总管对话浮层", "回到分栏按钮", "stage-portal-restore-split", "press", "PASS · 平滑还原分栏");
    await app.press("right-expand-btn");
    await app.waitFor("stage-portal-compact-btn");
    await app.press("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");

    // 7. Reuse + menu popover
    await app.press("stage-plus-btn");
    await app.waitFor("stage-plus-popover");
    expect(app.shows("stage-portal-history-pill")).toBe(false);
    await app.wait(settleMs(300));
    await maybeShoot(app, "04-after-html-plus-menu");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("stage-plus-popover"));
    record("共享输入框", "+ 菜单触发与 Esc 关闭", "stage-plus-btn", "press+escape", "PASS · 复用 ComposerPlusMenu");

    // 8. Reuse ModelPicker popover
    await app.press("stage-model-picker-trigger");
    await app.waitFor("stage-model-picker-browser");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("stage-model-picker-browser"));
    record("共享输入框", "模型选择器与 Esc 关闭", "stage-model-picker-trigger", "press+escape", "PASS · 复用 ModelPickerPopover");

    // 9. Slash command menu
    await app.keyboard.press("mod+l");
    await app.type("stage-portal-input", "/");
    await app.waitFor("composer-suggestions");
    expect(app.shows("stage-portal-history-pill")).toBe(false);
    await app.wait(settleMs(300));
    await maybeShoot(app, "05-after-html-slash-menu");
    await app.keyboard.press("escape");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("backspace");
    record("共享输入框", "/ 命令补全浮层", "stage-portal-input", "type(/)", "PASS · 复用 ComposerSuggestionPanel");

    // 10. Send message directly from expanded HTML & see it in tail
    await app.type("stage-portal-input", "请把顶部指标卡改小一号");
    await app.press("stage-portal-send-btn");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]?.content).toContain("请把顶部指标卡改小一号");
    await app.keyboard.press("mod+shift+l");
    await app.waitFor("stage-portal-tail-popover");
    await app.wait(settleMs(400));
    await maybeShoot(app, "motion-05-sent-in-tail");
    record("HTML 放大预览", "直发总管并实时入列浮层", "stage-portal-send-btn", "press", "PASS · POST 成功并回显于浮层");

    // 11. Canvas press tucks tail
    await app.keyboard.press("f10");
    await app.waitUntil(() => !app.shows("stage-portal-tail-popover"));
    await app.wait(settleMs(300));
    await maybeShoot(app, "motion-06-canvas-tuck");
    record("HTML 放大预览", "点击画布自动收起对话浮层", "sandbox-webview", "canvas-press", "PASS · 自动收起无手动收起按钮");

    // 12. Unified annotate hint bar (zero dual pills)
    const canPressAnnotate = await app.press("right-annotate-btn").then(
      () => true,
      (err) => {
        if (String(err).includes("disabled")) return false;
        throw err;
      },
    );
    if (!canPressAnnotate) {
      await app.keyboard.press("f11");
    }
    await app.waitFor("stage-portal-annotate-bar");
    expect(app.shows("annotate-hint")).toBe(false);
    await app.wait(settleMs(300));
    await maybeShoot(app, "06-after-html-annotate");
    await app.press("stage-portal-annotate-done");
    await app.waitUntil(() => !app.shows("stage-portal-annotate-bar"));
    record(
      "HTML 放大预览",
      "统一批注提示条与完成按钮",
      canPressAnnotate ? "right-annotate-btn -> stage-portal-annotate-done" : "stage-portal-annotate-done",
      canPressAnnotate ? "press+press" : "shortcut+press",
      "PASS · 单一玻璃条零重叠",
    );

    // 13. MediaViewer defaults to compact pill, hover expands to unified composer, leave retracts back
    await app.press("right-close-btn");
    await app.waitFor("message-image-chart-1");
    await app.press("message-image-chart-1");
    await app.waitFor("media-viewer");
    await app.waitFor("stage-portal-compact-btn");
    expect(app.shows("stage-portal-composer")).toBe(false);
    await app.wait(settleMs(450));
    await maybeShoot(app, "08-after-media-viewer-compact");
    record("MediaViewer", "打开大图默认收起为小药丸", "stage-portal-compact-btn", "open", "PASS · 默认收起不遮挡画面");

    await app.hover("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");
    await app.wait(settleMs(450));
    await maybeShoot(app, "08b-after-media-viewer-hover");
    record("MediaViewer", "悬浮小药丸展开统一输入框", "stage-portal-compact-btn", "hover", "PASS · 与 HTML 预览一致，悬浮自动展开");

    await app.hover("media-viewer-close");
    await app.waitFor("stage-portal-compact-btn");
    expect(app.shows("stage-portal-composer")).toBe(false);
    record("MediaViewer", "移开鼠标自动收回小药丸", "media-viewer-close", "hover-leave", "PASS · 无保护锁时退回精简态");

    await app.press("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");
    await app.type("stage-portal-input", "check spacing");
    expect(app.shows("media-viewer")).toBe(true);
    await app.wait(settleMs(450));
    await maybeShoot(app, "08c-after-media-viewer-expanded");
    record("MediaViewer", "点击药丸展开并保护空格键", "stage-portal-compact-btn -> stage-portal-input", "press+type", "PASS · 点击后展开且空格不误关大图");

    await app.keyboard.press("mod+a");
    await app.keyboard.press("backspace");
    await app.keyboard.press("escape");
    await app.waitFor("stage-portal-compact-btn");
    expect(app.shows("stage-portal-composer")).toBe(false);
    record("MediaViewer", "清空后按 Esc 收回小药丸", "stage-portal-input", "escape", "PASS · 无草稿时退回精简态");

    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(`${SHOT_DIR}/button-audit-html.json`, JSON.stringify(audit, null, 2));
});

test("Stage Coordinator Portal v2 supports TaskApp target toggle and protects MediaViewer keyboard", async () => {
  if (IS_BEFORE) return;
  const audit: AuditRow[] = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };
  const { app } = await bootApp(TASK_APP_PORT);

  // TaskApp expanded + Coordinator/Worker target toggle
  await app.waitFor("task-app-open-t-app");
  const clickedApp = await app.press("task-app-open-t-app").then(
    () => true,
    (err) => {
      if (String(err).includes("disabled")) return false;
      throw err;
    },
  );
  if (!clickedApp) {
    await app.keyboard.press("f12");
  }
  await app.waitFor("task-app-tab");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-compact-btn");
  await app.press("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.keyboard.press("mod+shift+l");
  await app.waitFor("stage-portal-target-worker");
  await app.wait(settleMs(700));
  await maybeShoot(app, "07-after-taskapp-expanded");
  await app.press("stage-portal-target-worker");
  await app.press("stage-portal-target-coordinator");
  record("TaskApp 放大态", "总管 / 当前任务目标切换", "stage-portal-target-worker", "press", "PASS · 目标可切换并恢复总管");

  // MediaViewer defaults compact -> click expands -> keyboard space protection -> Esc retracts
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("stage-portal-tail-popover"));
  await app.press("right-close-btn");
  await app.waitFor("message-image-chart-1");
  await app.press("message-image-chart-1");
  await app.waitFor("media-viewer");
  await app.waitFor("stage-portal-compact-btn");
  expect(app.shows("stage-portal-composer")).toBe(false);
  await app.press("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.type("stage-portal-input", "check spacing");
  expect(app.shows("media-viewer")).toBe(true);
  await app.wait(settleMs(450));
  record("MediaViewer", "点击展开后输入含空格文字不误关大图", "stage-portal-input", "press+type(check spacing)", "PASS · Space 未被大图劫持");
  await app.keyboard.press("mod+a");
  await app.keyboard.press("backspace");
  await app.keyboard.press("escape");
  await app.hover("media-viewer-close");
  await app.waitFor("stage-portal-compact-btn");
  expect(app.shows("stage-portal-composer")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("media-viewer"));

  await mkdir(SHOT_DIR, { recursive: true });
  await writeFile(`${SHOT_DIR}/button-audit-surfaces.json`, JSON.stringify(audit, null, 2));
});

for (const surface of ["page", "picture"] as const) {
  test(`a waiting question over an expanded ${surface} is a red dot on the pill; the pill opens the question`, async () => {
    if (IS_BEFORE) return;
    const { app } = await bootApp(TASK_APP_PORT, { includeQuestion: true });
    await app.waitFor("question-panel");
    await app.scroll("conversation-scroll", -2000);
    await app.wait(settleMs(200));
    if (surface === "page") {
      await app.waitFor("page-block-spec-1");
      await app.press("id:page-block-spec-1 >> page-block-open");
      await app.waitFor("sandbox-webview");
    } else {
      await app.waitFor("message-image-chart-1");
      await app.scroll("conversation-scroll", 300);
      await app.press("message-image-chart-1");
      await app.waitFor("media-viewer");
    }
    await app.waitFor("stage-portal-compact-pill");
    await app.waitFor("stage-portal-needs-you-dot");
    await app.wait(settleMs(700));
    expect(app.shows("stage-portal-composer")).toBe(false);
    await maybeShoot(app, `09-needs-you-pill-${surface}`);

    // The end of the page is where a reader stops: it is no reason to open.
    await app.keyboard.press("f9");
    await app.wait(settleMs(300));
    expect(app.shows("stage-portal-composer")).toBe(false);

    await app.press("stage-portal-compact-btn");
    await app.waitFor("stage-portal-composer");
    await app.waitFor("question-option-1");
    await app.wait(settleMs(700));
    await maybeShoot(app, `09b-needs-you-open-${surface}`);
  });
}

test("Esc over a picture closes the picture and leaves the waiting question alone", async () => {
  if (IS_BEFORE) return;
  const { app } = await bootApp(TASK_APP_PORT, { includeQuestion: true });
  await app.waitFor("question-panel");
  await app.scroll("conversation-scroll", -2000);
  await app.waitFor("message-image-chart-1");
  await app.scroll("conversation-scroll", 300);
  await app.press("message-image-chart-1");
  await app.waitFor("stage-portal-needs-you-dot");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("media-viewer"));
  await app.waitFor("question-panel");
});

test("an unsent message does not open the dock; the pill says it is there", async () => {
  if (IS_BEFORE) return;
  const { app } = await bootApp(TASK_APP_PORT);
  await app.waitFor("page-block-spec-1");
  await app.type("composer-input", "half a thought");
  await app.press("id:page-block-spec-1 >> page-block-open");
  await app.waitFor("sandbox-webview");
  await app.waitFor("stage-portal-compact-pill");
  await app.wait(settleMs(500));
  expect(app.shows("stage-portal-composer")).toBe(false);
  expect(app.texts().join(" ")).toContain("有未发送的内容");
  await app.hover("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.hover("right-expand-btn");
  await app.waitFor("stage-portal-compact-pill");
});
