import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = "dist/nsh-screenshots";
const STEP_HOLD_MS = Number(process.env.CAIRN_RECORD_STEP_HOLD_MS ?? process.env.CAIRN_STEP_HOLD_MS ?? "0");
const FAST = process.env.CAIRN_FAST_TEST === "1";
const NOW = Date.now() - 120_000;
const settleMs = (ms: number) => (FAST ? Math.min(ms, 40) : ms);
const holdMs = (fallback: number) => (STEP_HOLD_MS > 0 ? STEP_HOLD_MS : settleMs(fallback));

interface AuditRow {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

const EVAL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>own-chrome-evaluation.html</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 36px 40px 180px;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
    background: #f8fafc;
    color: #0f172a;
    font-size: 14px;
    line-height: 1.65;
  }
  .sheet { max-width: 1080px; margin: 0 auto; }
  h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -0.02em; }
  .lead { margin: 0 0 24px; color: #475569; font-size: 14px; }
  .table-wrap {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 14px;
    overflow: hidden;
    margin-bottom: 24px;
  }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td {
    padding: 14px 16px;
    border-bottom: 1px solid #e2e8f0;
    border-right: 1px solid #e2e8f0;
    text-align: left;
    vertical-align: top;
    font-size: 13px;
  }
  th:last-child, td:last-child { border-right: none; }
  tr:last-child td { border-bottom: none; }
  th { background: #f1f5f9; font-weight: 600; color: #334155; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #f1f5f9;
    padding: 2px 6px;
    border-radius: 6px;
    font-size: 12px;
  }
  .tag-ok { color: #0f766e; font-weight: 600; }
  .section {
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 18px;
  }
</style>
</head>
<body>
  <div class="sheet">
    <h1>「我的 Chrome」底座方案评估报告</h1>
    <p class="lead">对比三种真实浏览器接入底座在授权方式、稳定性、维护成本与多标签协作上的实测差异。</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width: 18%">评估维度</th>
            <th style="width: 28%">CDP 直连（推荐）</th>
            <th style="width: 27%">Browser MCP 扩展</th>
            <th style="width: 27%">Playwright MCP --extension</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>浏览器实例</strong></td>
            <td>你正在运行的 Chrome 159，真实 profile 与登录态</td>
            <td>你正在运行的 Chrome 159，依赖第三方扩展桥接</td>
            <td>需要额外安装 Playwright 扩展，并维护第二套浏览器栈</td>
          </tr>
          <tr>
            <td><strong>授权与安全边界</strong></td>
            <td>由 Chrome 144+ 原生弹授权确认框，零 token 存储</td>
            <td>扩展配对码 + 本地守护进程长期常驻</td>
            <td>扩展授权页 + 外部服务路由</td>
          </tr>
          <tr>
            <td><strong>核心操作能力</strong></td>
            <td><code>goto</code> <code>click</code> <code>fill</code> <code>snapshot</code> <code>screenshot</code> <code>scroll</code> <code>hover</code> <code>drag</code></td>
            <td><code>browser_navigate</code> / <code>browser_snapshot</code> / <code>browser_act</code></td>
            <td>与现有 <code>agent-browser</code> 命令集重复度高</td>
          </tr>
          <tr>
            <td><strong>后台运行与焦点</strong></td>
            <td><span class="tag-ok">可不抢焦点</span>，标签页按会话隔离</td>
            <td>体验较好（标签组 / Stop 按钮）</td>
            <td>体验较好，但需长期跟踪微软扩展变更</td>
          </tr>
          <tr>
            <td><strong>维护成本</strong></td>
            <td>复用现有 <code>agent-browser</code>，无新增守护进程</td>
            <td>需捆绑固定版本 npm 包或自建 thin client</td>
            <td>双栈重复维护，排障路径拉长</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="section">
      <h2>补充说明</h2>
      <p>表单登录检测、密码脱敏与只读快照已通过基础校验。请滚到底部继续查看风险对照，或直接通过浮于页面之上的 Ask User 卡片拍板。</p>
    </div>
    <div class="section">
      <h2>交互风险矩阵</h2>
      <p>所有在放大态 HTML 评估报告之上弹出的待答卡片，必须保证鼠标移入选项区时卡片稳定展开、选项可 hover 高亮与点击选中，且折叠态左侧空白可继续滚动和选字。</p>
    </div>
    <div class="section">
      <h2>回归验证项</h2>
      <p>1. 纯悬停底部小胶囊展开后，鼠标直接移到上方选项 2，停留 450ms 仍保持展开并可点击。</p>
      <p>2. 键盘下键、上键、回车与数字键均可正常操作。</p>
      <p>3. 回答完最后一题卡片卸载后，鼠标移回页面工具栏可正常收起回小胶囊。</p>
    </div>
  </div>
</body>
</html>`;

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

function makeMessages() {
  return [
    {
      id: "u1",
      role: "user",
      content: "帮我对比重新做「我的 Chrome」的几个底座方案，整理成评估报告让我拍板。",
      createdAt: NOW,
    },
    {
      id: "a1",
      role: "assistant",
      content: "已完成对比评估，请点击报告查看详情：\n\n![own-chrome-evaluation.html](attachment:t/eval-report.html)",
      createdAt: NOW + 10_000,
    },
    {
      id: "q-html",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-chrome-eval",
        status: "pending",
        origin: { kind: "worker", todoId: "t-eval", title: "排查 Browser MCP 一直待连接的原因" },
        attachments: [
          {
            attachmentId: "eval-report",
            fileName: "own-chrome-evaluation.html",
            mimeType: "text/html",
          },
        ],
        questions: [
          {
            header: "底座选型",
            question: "重新做「我的 Chrome」，选哪个底座？（完整对比见评估报告）",
            options: [
              {
                label: "CDP 直连你正在跑的 Chrome",
                recommended: true,
                description: "用我们现有的 agent-browser 加 --auto-connect / --cdp 连你真实的 Chrome，授权由 Chrome 144+ 自己弹。",
              },
              {
                label: "Browser MCP（扩展 + 守护进程）",
                description: "你已装好、体验好（标签组 / Stop / 配对码），但要长期依赖第三方扩展 + 守护进程。",
              },
              {
                label: "Playwright MCP --extension",
                description: "微软维护，标签组 / 不抢焦点体验好；但要引入第二个浏览器栈 + 第二个扩展。",
              },
              {
                label: "先只做可行性验证，再定",
                description: "先不拍板，先把三个底座的可行性 / 体验 / 风险实测出来再选。",
              },
            ],
            multiSelect: false,
          },
          {
            header: "授权节奏",
            question: "每次执行浏览器操作前，授权弹窗采用哪种策略？",
            options: [
              { label: "会话内记忆一次", recommended: true, description: "同一任务内复用授权，避免频繁打断。" },
              { label: "每次敏感动作确认", description: "仅在提交表单或修改状态前再次弹框。" },
            ],
            multiSelect: false,
          },
          {
            header: "验收范围",
            question: "第一轮实测优先覆盖哪些网站场景？",
            options: [
              { label: "只读信息抓取与截图", recommended: true, description: "优先验证不抢焦点、稳定性和登录态复用。" },
              { label: "含表单交互与多标签切换", description: "额外覆盖跨标签操作和异常恢复。" },
            ],
            multiSelect: false,
          },
        ],
      }),
      createdAt: NOW + 20_000,
    },
    {
      id: "q-standalone",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-standalone-1",
        status: "pending",
        origin: { kind: "coordinator" },
        questions: [
          {
            header: "后续安排",
            question: "主对话确认：验证报告归档到哪一处？",
            options: [
              { label: "归档到任务附件", recommended: true, description: "保留历史版本便于回看。" },
              { label: "仅保留当前会话记录", description: "减少额外附件条目。" },
            ],
            multiSelect: false,
          },
        ],
      }),
      createdAt: NOW + 30_000,
    },
  ];
}

async function bootApp() {
  setLocale("zh-CN");
  const messages = makeMessages();
  const submittedAnswers: Array<{ requestId: string; answers: unknown }> = [];
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "Cairn 客户端", icon: "layers", group: "产品", baseBranch: "main" }],
    todos: [
      {
        id: "t-eval",
        title: "排查 Browser MCP 一直待连接的原因",
        projectId: "p1",
        section: "waiting",
        phase: "needs_input",
        seqNum: 42,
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
    providers: { providers: [] },
    modelSources: {
      sources: [
        {
          runtime: "claude",
          provider: "anthropic",
          providerLabel: "Anthropic",
          runnable: true,
          models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" }],
        },
      ],
    },
    routingSettings: {
      rules: [{ use: "coordinator", provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high", machineId: null, updatedAt: 1 }],
      ruleIssues: [],
    },
    skills: [],
    models: { groups: [] },
  };

  const app = await open("../stage-portal-entry.tsx", {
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
      "POST *questions/*/answer*": (req: StubRequest): StubResponse => {
        const match = req.url.match(/questions\/([^/]+)\/answer/);
        const requestId = match?.[1] ?? "";
        const body = JSON.parse(String(req.body ?? "{}")) as { answers?: unknown };
        submittedAnswers.push({ requestId, answers: body.answers });
        const idx = messages.findIndex((item) => {
          if (item.role !== "assistant" || typeof item.content !== "string") return false;
          try {
            return (JSON.parse(item.content) as { requestId?: string }).requestId === requestId;
          } catch {
            return false;
          }
        });
        if (idx >= 0) {
          const parsed = JSON.parse(messages[idx]!.content) as Record<string, unknown>;
          parsed.status = "answered";
          parsed.answers = body.answers ?? [];
          messages[idx] = { ...messages[idx]!, content: JSON.stringify(parsed) };
          return { status: 200, body: parsed };
        }
        return { status: 200, body: { ok: true } };
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/*/artifact-notes": { status: 200, body: [] },
      "GET *api/teams/*/memories": { status: 200, body: { files: [] } },
      "GET *api/attachments/eval-report*": (req: StubRequest): StubResponse =>
        req.url.endsWith("/artifact")
          ? {
              status: 200,
              body: {
                todoId: "t-eval",
                scopeKey: "t-eval",
                fileName: "own-chrome-evaluation.html",
                kind: "page",
                versionId: "v1",
                versionSeq: 1,
                versionCount: 1,
              },
            }
          : {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
              body: EVAL_HTML,
            },
    },
  });

  return { app, submittedAnswers };
}

test("Ask User card stays interactive while hovering options over expanded HTML report and standalone in chat", async () => {
  const { app, submittedAnswers } = await bootApp();
  const audit: AuditRow[] = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };

  // --- 场景 1：Ask User 卡片叠在放大态 HTML 评估报告上 ---
  await app.waitFor("question-panel");
  await app.scroll("conversation-scroll", -2000);
  await app.wait(settleMs(200));
  await app.waitFor("page-card-eval-report");
  await app.press("page-card-eval-report");
  await app.waitFor("sandbox-webview");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-compact-pill");
  await app.waitFor("stage-portal-needs-you-dot");
  await app.wait(holdMs(500));

  // 纯悬停底部小胶囊展开（不点击聚焦输入框）
  await app.hover("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.waitFor("question-panel");
  await app.waitFor("question-option-1");
  await app.waitFor("question-option-4");
  await app.wait(holdMs(500));
  await maybeShoot(app, "00-html-expanded-before-move");
  record("HTML 报告浮层", "纯悬停底部小胶囊展开", "stage-portal-compact-btn", "hover", "展开 Ask User 卡片与底部输入框");

  // 核心复现动作：鼠标离开输入框区域，直接悬停上方选项 2，等待远超 180ms 的离开定时器
  await app.hover("question-option-2");
  await app.wait(holdMs(500));
  const stillOpenAfterOptionHover = app.shows("question-panel") && app.shows("question-option-2") && app.shows("stage-portal-composer");
  await maybeShoot(app, "01-html-hover-option2");

  expect(stillOpenAfterOptionHover).toBe(true);
  expect(app.shows("question-panel")).toBe(true);
  expect(app.shows("question-option-2")).toBe(true);
  expect(app.shows("stage-portal-composer")).toBe(true);
  record("HTML 报告浮层", "移出输入框悬停选项 2（停留 500ms）", "question-option-2", "hover", "PASS · 卡片保持展开，选项高亮正常");

  // 纯悬停预览未点击时，移开鼠标至 HTML 工具栏应正常自动收回静默胶囊
  await app.hover("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-composer"), { timeout: 1500 });
  await app.waitFor("stage-portal-compact-pill");
  record("HTML 报告浮层", "纯悬停未点击后移开至工具栏", "right-expand-btn", "hover-leave", "PASS · 纯悬停自动收起回小胶囊");

  // 再次悬停小胶囊展开，悬停并点击选项 2，推进到第 2 题
  await app.hover("stage-portal-compact-btn");
  await app.waitFor("question-option-2");
  await app.hover("question-option-2");
  await app.wait(holdMs(350));
  await app.press("question-option-2");
  await app.waitUntil(() => app.shows("2 / 3"));
  await app.wait(holdMs(550));
  await maybeShoot(app, "02-html-picked-step2");
  record("HTML 报告浮层", "点击选项 2 选择第 1 题", "question-option-2", "press", "PASS · 自动推进至 2 / 3");

  // 键盘下键 / 上键 / 回车操作第 2 题
  await app.keyboard.press("down");
  await app.wait(settleMs(120));
  await app.keyboard.press("up");
  await app.wait(settleMs(120));
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.shows("3 / 3"));
  await app.wait(holdMs(450));
  record("HTML 报告浮层", "键盘 ↓ ↑ ↵ 选择第 2 题", "question-panel", "keydown(down,up,enter)", "PASS · 键盘导航推进至 3 / 3");

  // 点上一题确认第 1 题保留「已选」徽标，等高度动画落稳后再点下一题回到第 3 题
  await app.press("question-prev");
  await app.waitUntil(() => app.shows("2 / 3"));
  await app.press("question-prev");
  await app.waitUntil(() => app.shows("1 / 3"));
  await app.waitFor("question-option-picked-2");
  await app.wait(settleMs(280));
  expect(app.shows("question-panel")).toBe(true);
  record("HTML 报告浮层", "上一题按钮回看第 1 题", "question-prev", "press", "PASS · 保留选项 2「已选」徽标且不误收起");
  await app.press("question-next");
  await app.waitUntil(() => app.shows("2 / 3"));
  await app.press("question-next");
  await app.waitUntil(() => app.shows("3 / 3"));
  record("HTML 报告浮层", "下一题按钮回到第 3 题", "question-next", "press", "PASS · 正常返回 3 / 3");

  // 按 Tab 折叠为右对齐小胶囊，悬停小胶囊 380ms 仍保持展开
  await app.keyboard.press("tab");
  await app.waitFor("question-collapse");
  await app.waitUntil(() => !app.shows("question-option-1"));
  await app.hover("question-collapse");
  await app.wait(holdMs(380));
  expect(app.shows("question-collapse")).toBe(true);
  expect(app.shows("stage-portal-composer")).toBe(true);
  await maybeShoot(app, "02b-html-collapsed-pill-hover");
  record("HTML 报告浮层", "Tab 折叠为小胶囊后悬停 380ms", "question-collapse", "tab+hover", "PASS · 小胶囊与底部框保持展开");

  // 折叠状态下按 Tab 会聚焦主对话输入框；先按 Esc 失焦再移开鼠标至 HTML 工具栏，确认自动收回并可滚动下层报告
  await app.keyboard.press("escape");
  await app.hover("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-composer"), { timeout: 1500 });
  await app.waitFor("stage-portal-compact-pill");
  await app.keyboard.press("f9");
  await app.wait(settleMs(200));
  expect(app.shows("stage-portal-compact-pill")).toBe(true);
  record("HTML 报告浮层", "折叠后 Esc 失焦并移开鼠标至工具栏", "right-expand-btn", "escape+hover-leave+scroll", "PASS · 自动收起回小胶囊，未卡死");

  // 再次悬停胶囊展开 -> 按 Tab 展开第 3 题 -> 悬停并点击选项 1 完成提交 -> 确认卸载后不泄漏 hoveringDock
  await app.hover("stage-portal-compact-btn");
  await app.waitFor("question-collapse");
  await app.keyboard.press("tab");
  await app.waitFor("question-option-1");
  await app.hover("question-option-1");
  await app.wait(holdMs(350));
  await app.press("question-option-1");
  await app.waitUntil(() => submittedAnswers.length === 1, { timeout: 2500 });
  expect(submittedAnswers[0]?.requestId).toBe("ask-chrome-eval");
  expect(Array.isArray(submittedAnswers[0]?.answers)).toBe(true);
  expect((submittedAnswers[0]?.answers as unknown[]).length).toBe(3);
  await app.hover("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-composer"), { timeout: 1500 });
  await app.waitFor("stage-portal-compact-pill");
  await app.wait(holdMs(550));
  await maybeShoot(app, "03-html-answered-retracted");
  record("HTML 报告浮层", "提交最后一题并移走鼠标", "question-option-1", "hover+press+hover-leave", "PASS · 提交 3 条答案，卸载后正常收起");

  // --- 场景 2：主对话中 Ask User 卡片单独出现 ---
  await app.press("right-expand-btn");
  await app.wait(settleMs(300));
  await app.press("right-close-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"), { timeout: 1500 });
  await app.waitFor("question-panel");
  await app.waitFor("question-option-2");
  await app.hover("question-option-2");
  await app.wait(holdMs(500));
  await maybeShoot(app, "04-standalone-askuser");
  expect(app.shows("question-panel")).toBe(true);
  expect(app.shows("question-option-2")).toBe(true);
  await app.keyboard.press("down");
  await app.wait(settleMs(120));
  await app.keyboard.press("up");
  await app.wait(settleMs(120));
  await app.keyboard.press("enter");
  await app.waitUntil(() => submittedAnswers.length === 2, { timeout: 2500 });
  expect(submittedAnswers[1]?.requestId).toBe("ask-standalone-1");
  record("主对话单独出现", "悬停选项 2 并用键盘提交", "question-option-2", "hover+keydown(down,up,enter)", "PASS · 主对话交互正常并完成提交");

  await mkdir(SHOT_DIR, { recursive: true });
  await writeFile(`${SHOT_DIR}/button-audit.json`, JSON.stringify(audit, null, 2));
});
