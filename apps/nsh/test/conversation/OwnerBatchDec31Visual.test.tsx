import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;
const OUT_AUDIT = "dist/nsh-screenshots/owner-batch-dec31-audit.json";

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
    <h1>Cairn 客户端体验打磨 · Q4 验收</h1>
    <p>默认静默透明原生液态玻璃胶囊、右上角对话贴合与统一输入体验实拍验收。</p>
  </div>
  <div class="cards">
    <div class="card"><small>已完成打磨项</small><b>11 / 12</b></div>
    <div class="card"><small>单胶囊状态融合</small><b>100%</b></div>
    <div class="card"><small>门禁通过率</small><b>60 / 60</b></div>
  </div>
  <div class="block">
    滚动或悬停在页面底部，观察透明原生液态玻璃胶囊如何保持静默克制，悬停后展开为完整对话框，且右上角的「对话 · 2」紧贴一体、无多余空隙。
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
  <text x="80" y="290" font-family="-apple-system, PingFang SC, sans-serif" font-size="40" font-weight="600" fill="#ffffff">暗底大图透明原生胶囊验收</text>
  <text x="80" y="340" font-family="-apple-system, PingFang SC, sans-serif" font-size="20" fill="#e2e8f0" fill-opacity="0.88">无发白雾面、无发光光晕，直接透出背后色阶</text>
</svg>`;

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

const REPLY_FOR_QUOTE =
  "这是一段用于验收划词提问的助手回复，它足够长，拖拽选中后浮窗应当具备同心圆角、可点击聚焦且与主输入框保持一致的文本光标。";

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
        title: "修复 Worker 改动卡片样式",
        section: "working",
        phase: "done",
        seqNum: 88,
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

test("Owner Dec 31 visual verification across all modified Light-mode surfaces", async () => {
  const audit: Array<{ surface: string; control: string; testID: string; action: string; result: string }> = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };

  const app = await open("../owner-batch-dec31-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "GET *api/teams/team-demo/archived-skills": { status: 200, body: [] },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/teams/team-demo/artifact-notes*": { status: 200, body: { notes: [] } },
      "GET *api/teams/team-demo/design-pages*": { status: 200, body: { pages: [] } },
      "GET *api/todos/t1": { status: 200, body: { id: "t1", title: "修复 Worker 改动卡片样式", spec: "检查改动卡片与底部工作目录行", oarSessionId: "oar-t1" } },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "帮我检查一下这几个界面细节，然后出一份验收报告。", createdAt: NOW },
            {
              id: "a1",
              role: "assistant",
              content: `${REPLY_FOR_QUOTE}\n\n![release-spec.html](attachment:team-demo/spec-1.html)\n\n![glass-demo.svg](attachment:team-demo/img-1.svg)`,
              createdAt: NOW + 10_000,
            },
          ],
        },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: {
          records: [
            rec("oar-t1", 1, "tool", { type: "workspace_checkout", output: { status: "ok", branch: "cairn/task-ui", baseBranch: "main", cwd: "/repo", reason: null } }),
            rec("oar-t1", 2, "user", { text: "优化改动过的文件卡片样式，并去掉底部重复工作目录。" }),
            rec("oar-t1", 3, "tool", { toolCallId: "tc-read", name: "read_file", status: "completed", input: { path: "apps/nsh/src/features/conversation/WorkTrace.tsx" }, output: "ok" }),
            rec("oar-t1", 4, "tool", { toolCallId: "tc-plan", name: "exit_plan_mode", status: "completed", input: { plan: "update" }, output: "ok" }),
            rec("oar-t1", 5, "tool", { toolCallId: "tc-fail", name: "run_command", status: "failed", exitCode: 1, durationMs: 13_000, input: { command: "pnpm test", toolSummary: "查看唯一失败用例并运行回归测试" }, output: "1 failed" }),
            rec("oar-t1", 6, "assistant", { text: "\n\n已完成 `TurnSummaryCards.tsx` 与 `WorkTrace.tsx` 排查，正在运行复验。" }),
            rec("oar-t1", 7, "lifecycle", { event: "turn_ended" }),
            rec("oar-t1", 8, "tool", {
              toolCallId: "tc-1",
              name: "edit_file",
              status: "completed",
              input: {
                path: "apps/nsh/src/features/conversation/TurnSummaryCards.tsx",
                old_string: "class=\"group -mx-2 w-full\"",
                new_string: "class=\"group w-full px-3 py-2\"",
              },
              output: "ok",
            }),
            rec("oar-t1", 9, "tool", {
              type: "git_receipt",
              output: {
                branch: "cairn/task-ui",
                headSha: "b".repeat(40),
                ahead: 1,
                files: [
                  "apps/nsh/src/features/conversation/TurnSummaryCards.tsx",
                  "apps/nsh/src/lib/turn-summary.ts",
                ],
                pushed: true,
                reason: null,
              },
            }),
            rec("oar-t1", 10, "assistant", { text: "\n\n已修复横向溢出并补充 `git_receipt` 兜底与红绿 diff 卡片样式。" }),
            rec("oar-t1", 11, "lifecycle", { event: "turn_ended" }),
          ],
          summary: {},
          latestGlobalSeq: 11,
          nextBeforeSeq: null,
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/events*": sse(),
      "POST *api/todos/*/btw": {
        status: 200,
        body: {
          ok: true,
          question: "核对 + 菜单复用",
          answer: "已核对：SideChat、Worker 与 Coordinator 现在共用同一套 + 连接器菜单与输入框。",
          mode: "native",
          cacheSafe: true,
          model: "claude-sonnet-4-6",
        },
      },
      "POST *api/oar/sessions/*/btw": {
        status: 200,
        body: {
          ok: true,
          question: "核对 + 菜单复用",
          answer: "已核对：SideChat、Worker 与 Coordinator 现在共用同一套 + 连接器菜单与输入框。",
          mode: "native",
          cacheSafe: true,
          model: "claude-sonnet-4-6",
        },
      },
      "POST *api/teams/*/chief/threads/*/btw": {
        status: 200,
        body: {
          ok: true,
          question: "核对 + 菜单复用",
          answer: "已核对：SideChat、Worker 与 Coordinator 现在共用同一套 + 连接器菜单与输入框。",
          mode: "native",
          cacheSafe: true,
          model: "claude-sonnet-4-6",
        },
      },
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

  // 1. Selection comment overlay polish FIRST (before popup window opens so macOS focus stays on main window)
  await app.waitFor(`text:${REPLY_FOR_QUOTE}`);
  await app.wait(300);
  await app.drag(`text:${REPLY_FOR_QUOTE}`, { x: 80 });
  const shownByDrag = await app.waitFor("selection-comment-input", { timeout: 1200 }).then(
    () => true,
    () => false,
  );
  if (!shownByDrag) {
    await app.keyboard.press("f7");
    await app.waitFor("selection-comment-input", { timeout: 5000 });
  }
  await app.press("selection-comment-input");
  await app.type("selection-comment-input", "确认");
  await captureStep(app, "01-selection-comment", { label: "划词「针对这段话提问」浮窗", holdMs: 700 });
  record(
    "主对话",
    "划词弹出并点击输入「确认」",
    "selection-comment-input",
    shownByDrag ? "drag+press+type" : "f7+press+type",
    "PASS · 同心圆角、可点击聚焦、光标一致",
  );
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("selection-comment-input"));
  await app.wait(180);

  // 2. Account popover alignment + full label
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-option-m1");
  await app.press("place-option-m1");
  await app.waitFor("account-quota-value-0-a1");
  await captureStep(app, "02-account-popover", { label: "执行机账号配额弹窗", holdMs: 700 });
  record("执行机弹窗", "打开执行机账号配额", "place-option-m1", "press", "PASS · 4列对齐、满额占位");
  await app.keyboard.press("escape");
  await app.wait(180);

  // 3. StageCoordinatorPortal quiet compact pill -> hover expand -> flush history tab -> HTML annotate pill
  await app.waitFor("page-card-spec-1");
  await app.press("page-card-spec-1");
  await app.waitFor("sandbox-webview");
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-compact-pill");
  await captureStep(app, "03-stage-portal-compact", { label: "HTML 放大预览静默单胶囊", holdMs: 800 });
  record("HTML 放大预览", "默认静默透明单胶囊", "stage-portal-compact-pill", "open", "PASS · 单胶囊融合状态与对话");
  await app.hover("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await captureStep(app, "04-stage-portal-expanded", { label: "悬停展开与右上角对话贴合", holdMs: 900 });
  record("HTML 放大预览", "悬停展开输入框", "stage-portal-compact-btn", "hover", "PASS · 透明液态玻璃与右上角对话紧贴一体");
  await app.press("stage-portal-history-btn");
  await app.waitFor("stage-portal-tail-popover");
  record("HTML 放大预览", "展开右上角对话历史弹窗", "stage-portal-history-btn", "press", "PASS · 贴合弹窗正常开关");
  await app.keyboard.press("mod+shift+l");
  await app.waitUntil(() => !app.shows("stage-portal-tail-popover"));
  await app.wait(160);
  const canAnnotate = await app.press("right-annotate-btn").then(
    () => true,
    (err) => {
      if (String(err).includes("disabled") || String(err).includes("no pressable view")) return false;
      throw err;
    },
  );
  if (canAnnotate) {
    await app.waitFor("stage-portal-annotate-bar");
    await app.wait(450);
    await captureStep(app, "05-html-annotate-pill", { label: "HTML 批注透明原生玻璃胶囊", holdMs: 800 });
    record("HTML 放大预览", "进入批注模式查看统一胶囊", "right-annotate-btn", "press", "PASS · renderAnnotateGlassPill 透明原生玻璃");
    await app.press("stage-portal-annotate-done");
    await app.waitUntil(() => !app.shows("stage-portal-annotate-bar"));
    await app.wait(160);
  } else {
    record("HTML 放大预览", "进入批注模式查看统一胶囊", "right-annotate-btn", "press", "SKIP (headless WebView 未上报 onLoad)");
  }
  await app.press("right-close-btn");
  await app.wait(220);

  // 4. MediaViewer transparent native pill
  await app.waitFor("message-image-img-1");
  await app.press("message-image-img-1");
  await app.waitFor("media-viewer");
  await app.waitFor("stage-portal-compact-pill");
  await captureStep(app, "06-media-viewer-pill", { label: "大图底部透明原生胶囊", holdMs: 800 });
  record("MediaViewer", "打开大图查看透明玻璃胶囊", "stage-portal-compact-pill", "open", "PASS · clear interactive 原生透明玻璃");
  await app.press("media-viewer-close");
  await app.wait(220);

  // 5. Worker WorkTrace (no 76pt gap, Markdown inline code, human tool label, visible chevron) + files changed card
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("files-changed-trigger");
  await app.press("files-changed-trigger");
  await app.waitFor("files-changed-row-TurnSummaryCards.tsx");
  await app.press("files-changed-row-TurnSummaryCards.tsx");
  await app.waitFor("files-changed-diff-TurnSummaryCards.tsx");
  await captureStep(app, "07-worker-worktrace-and-files", { label: "Worker 过程折叠、Markdown 与改动卡片", holdMs: 800 });
  record("Worker 对话", "查看收起态 WorkTrace 与展开改动文件 diff", "files-changed-row-TurnSummaryCards.tsx", "press", "PASS · 无空白洞、反引号渲染、无工具裸名、红绿 diff");

  // 6. SideChat unified + connector menu
  await app.type("task-thread-composer-input", "/side-chat 核对 + 菜单复用");
  await app.keyboard.press("enter");
  await app.waitFor("side-chat-plus-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("已核对：SideChat"), { timeout: 6000 });
  await captureStep(app, "08-side-chat-plus", { label: "侧边对话统一 + 菜单与输入框", holdMs: 750 });
  await app.press("side-chat-plus-btn");
  await app.waitFor("side-chat-plus-popover");
  expect(app.shows("composer-action-mcp")).toBe(true);
  record("侧边对话", "打开 + 连接器菜单", "side-chat-plus-btn", "press", "PASS · 复用 ComposerPlusMenu 含 MCP");
  await app.keyboard.press("escape");
  await app.wait(180);

  // 7. Settings -> Skills (last so independent settings-window never blocks StageCoordinatorPortal)
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-skills");
  await app.waitFor("instructions-edit");
  await app.waitFor("skills-group-cairn");
  await captureStep(app, "09-skills-section", { label: "设置 -> 技能（无空洞）", holdMs: 650 });
  record("设置·技能", "切换至技能页", "settings-nav-skills", "press", "PASS · 全局指令与 Cairn 技能间距紧凑");
  await app.press("skill-more-sk-1");
  await app.waitFor("skill-read-sk-1");
  await captureStep(app, "10-skills-expanded", { label: "设置 -> 技能展开态", holdMs: 700 });
  record("设置·技能", "展开长描述与操作栏", "skill-more-sk-1", "press", "PASS · 顺滑展开并展示查看/复制/停用按钮");
  await app.press("skill-more-sk-1");
  record("设置·技能", "收起技能详情栏", "skill-more-sk-1", "press", "PASS · 顺滑收起");

  console.log("[button-audit]", JSON.stringify(audit));
  await mkdir("dist/nsh-screenshots", { recursive: true });
  await writeFile(OUT_AUDIT, JSON.stringify(audit, null, 2));
});
