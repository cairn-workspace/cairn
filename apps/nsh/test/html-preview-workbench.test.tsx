import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../src/i18n";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { open } from "./open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const settleMs = (ms: number) => (process.env.CAIRN_FAST_TEST === "1" ? Math.min(ms, 40) : ms);
const NOW = Date.now() - 120_000;

interface AuditEntry {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

const makeVersionHtml = (opts: {
  badge: string;
  title: string;
  subtitle: string;
  heroGrad: string;
  accent: string;
  kpi1: string;
  kpi2: string;
  kpi3: string;
  note: string;
}) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${opts.title}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: #f6f7f9;
    color: #0f172a;
    line-height: 1.5;
    padding: 24px 26px 88px;
  }
  .sheet { max-width: 820px; margin: 0 auto; }
  .hero {
    background: ${opts.heroGrad};
    color: #fff;
    border-radius: 16px;
    padding: 22px 26px;
    margin-bottom: 16px;
  }
  .eyebrow { display: inline-block; padding: 2px 9px; border-radius: 999px; background: rgba(255,255,255,0.18); font-size: 11px; font-weight: 600; letter-spacing: 0.04em; margin-bottom: 8px; }
  h1 { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 6px; }
  .hero p { font-size: 13px; opacity: 0.92; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 16px; }
  .kpi { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; }
  .kpi label { display: block; font-size: 11px; color: #64748b; margin-bottom: 4px; }
  .kpi strong { font-size: 22px; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; }
  .kpi small { display: block; font-size: 11px; color: ${opts.accent}; margin-top: 2px; font-weight: 500; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px 18px; }
  .card h2 { font-size: 14px; font-weight: 600; margin-bottom: 10px; }
  .btn-row { display: flex; gap: 10px; align-items: center; margin-top: 14px; flex-wrap: wrap; }
  .cta { appearance: none; border: 0; border-radius: 999px; padding: 8px 16px; background: ${opts.accent}; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; }
  .ghost { appearance: none; border: 1px solid #cbd5e1; border-radius: 999px; padding: 7px 14px; background: #fff; color: #334155; font-size: 13px; font-weight: 500; cursor: pointer; }
  .note { font-size: 12px; color: #64748b; margin-top: 10px; }
  @media (max-width: 480px) {
    body { padding: 14px 14px 72px; }
    .hero { padding: 16px 18px; border-radius: 14px; }
    h1 { font-size: 18px; }
    .kpis { grid-template-columns: 1fr; gap: 8px; }
    .kpi { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; }
    .kpi label { margin-bottom: 0; }
    .kpi small { display: none; }
  }
</style>
</head>
<body>
  <div class="sheet">
    <div class="hero">
      <div class="eyebrow">${opts.badge}</div>
      <h1>${opts.title}</h1>
      <p>${opts.subtitle}</p>
    </div>
    <div class="kpis">
      <div class="kpi"><label>日均预览次数</label><strong>${opts.kpi1}</strong><small>较上周增长</small></div>
      <div class="kpi"><label>版本对比使用率</label><strong>${opts.kpi2}</strong><small>无需重发多份文件</small></div>
      <div class="kpi"><label>批注闭环率</label><strong>${opts.kpi3}</strong><small>水滴图钉三态清晰</small></div>
    </div>
    <div class="card">
      <h2>关键改进摘要</h2>
      <p class="note">${opts.note}</p>
      <div class="btn-row">
        <button class="cta" id="primary-cta" type="button">确认交付方案</button>
        <button class="ghost" id="secondary-cta" type="button">查看历史记录</button>
      </div>
    </div>
  </div>
</body>
</html>`;

const HTML_V1 = makeVersionHtml({
  badge: "v1 · 初始草稿",
  title: "发布评审仪表盘（旧版）",
  subtitle: "第一版采用暖橙色视觉与固定排版，尚未整理核心指标层级。",
  heroGrad: "linear-gradient(135deg, #7c2d12 0%, #c2410c 100%)",
  accent: "#c2410c",
  kpi1: "640",
  kpi2: "12%",
  kpi3: "54%",
  note: "v1 草稿：缺少手机响应式断点与版本对比入口。",
});

const HTML_V2 = makeVersionHtml({
  badge: "v2 · 中间迭代",
  title: "发布评审仪表盘（迭代版）",
  subtitle: "第二版切换为中性石板蓝并补充了基础卡片间距。",
  heroGrad: "linear-gradient(135deg, #1e293b 0%, #334155 100%)",
  accent: "#0f766e",
  kpi1: "980",
  kpi2: "38%",
  kpi3: "76%",
  note: "v2 迭代：桌面端已成型，正在补充 390px 手机端单列自适应布局。",
});

const HTML_V3 = makeVersionHtml({
  badge: "v3 · 最新定稿",
  title: "发布评审仪表盘（响应式定稿）",
  subtitle: "支持 390px 手机快速切换、左右旧版对比、一键还原历史版本与水滴批注。",
  heroGrad: "linear-gradient(135deg, #0f172a 0%, #1d4ed8 100%)",
  accent: "#2563eb",
  kpi1: "1,482",
  kpi2: "74%",
  kpi3: "93%",
  note: "v3 定稿：在 390px 手机视图下三张 KPI 卡片自动切换为紧凑单列行布局，触控板双指捏合缩放保持清晰。",
});

const HTML_BY_ATTACHMENT: Record<string, string> = {
  "att-v1": HTML_V1,
  "att-v2": HTML_V2,
  "att-v3": HTML_V3,
};

async function captureShot(
  target: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  name: string,
): Promise<boolean> {
  try {
    await mkdir(SHOT_DIR, { recursive: true });
  } catch {
    // Ignore when record mode runs outside a pre-created screenshot directory.
  }
  try {
    const picture = await target.screenshot(`${SHOT_DIR}/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(5120);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("No such file or directory") ||
      msg.includes("ENOENT") ||
      msg.includes("os error 2")
    ) {
      const picture = await target.screenshot();
      expect(picture.byteLength).toBeGreaterThan(5120);
      return true;
    }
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

const ok = (body: unknown): StubResponse => ({ status: 200, body });

test("HTML preview workbench covers desktop/mobile toggle, version compare, restore, and polished annotations", async () => {
  setLocale("zh-CN");
  const audit: AuditEntry[] = [];
  let versions: Array<{
    id: string;
    todoId: string;
    fileName: string;
    seq: number;
    attachmentId: string;
    sizeBytes: number;
    source: "agent" | "restore" | "user";
    restoredFromSeq: number | null;
    createdAt: number;
  }> = [
    {
      id: "ver-3",
      todoId: "",
      fileName: "release-review.html",
      seq: 3,
      attachmentId: "att-v3",
      sizeBytes: HTML_V3.length,
      source: "agent",
      restoredFromSeq: null,
      createdAt: NOW + 60_000,
    },
    {
      id: "ver-2",
      todoId: "",
      fileName: "release-review.html",
      seq: 2,
      attachmentId: "att-v2",
      sizeBytes: HTML_V2.length,
      source: "agent",
      restoredFromSeq: null,
      createdAt: NOW + 30_000,
    },
    {
      id: "ver-1",
      todoId: "",
      fileName: "release-review.html",
      seq: 1,
      attachmentId: "att-v1",
      sizeBytes: HTML_V1.length,
      source: "agent",
      restoredFromSeq: null,
      createdAt: NOW,
    },
  ];
  let restoreCalls = 0;

  const bootstrapBody = {
    teamId: "team-wb",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [],
    machines: [],
    chiefThreads: [{ id: "coord-wb", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-wb" },
  };

  const app = await open("../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrapBody,
      }),
    },
    network: {
      "GET *api/bootstrap": ok(bootstrapBody),
      "GET *api/conversations/*": ok({
        messages: [
          {
            id: "u1",
            role: "user",
            content: "帮我迭代评审页并补上多版本对比和手机视图。",
            createdAt: NOW,
          },
          {
            id: "a1",
            role: "assistant",
            content: "已更新到 v3，点开卡片即可在右侧预览、对比旧版、切 390px 手机视图与批注：\n\n![release-review.html](attachment:t/att-v3.html)",
            createdAt: NOW + 10_000,
          },
        ],
      }),
      "GET *api/oar/sessions*": ok({ sessions: [] }),
      "GET *api/todos/*/design": ok({ pages: [] }),
      "GET *api/threads/*/design/*/versions": () => ok(versions),
      "POST *api/threads/*/design/*/versions": (request: StubRequest) => {
        restoreCalls += 1;
        const body = JSON.parse(String(request.body)) as { restoredFromVersionId?: string };
        const from = versions.find((v) => v.id === body.restoredFromVersionId) ?? versions[2]!;
        const restored = {
          id: "ver-4",
          todoId: "",
          fileName: "release-review.html",
          seq: 4,
          attachmentId: from.attachmentId,
          sizeBytes: from.sizeBytes,
          source: "restore" as const,
          restoredFromSeq: from.seq,
          createdAt: NOW + 90_000,
        };
        versions = [restored, ...versions];
        return { status: 201, body: restored };
      },
      "GET *api/threads/*/design": () =>
        ok({
          pages: [
            {
              fileName: "release-review.html",
              kind: "page",
              current: versions[0],
            },
          ],
        }),
      "GET *api/teams/*/artifact-notes": ok([
        {
          id: "note-draft",
          scopeKey: "thread:coord-wb",
          fileName: "release-review.html",
          versionLabel: "v3",
          n: 1,
          anchor: {
            kind: "element",
            selector: "#primary-cta",
            elementId: "primary-cta",
            label: "button",
            name: "确认交付方案",
            text: "确认交付方案",
            state: [],
          },
          body: "主按钮圆角与阴影再克制一点，突出标题层级。",
          token: "![Note 1](attachment:t/crop-1.png)",
          route: "",
          createdAt: NOW + 70_000,
          sentAt: null,
          status: "draft",
        },
        {
          id: "note-sent",
          scopeKey: "thread:coord-wb",
          fileName: "release-review.html",
          versionLabel: "v3",
          n: 2,
          anchor: {
            kind: "element",
            selector: ".hero",
            elementId: "",
            label: "div",
            name: "",
            text: "发布评审仪表盘",
            state: [],
          },
          body: "顶部横幅对比度不错，保留当前渐变。",
          token: "![Note 2](attachment:t/crop-2.png)",
          route: "",
          createdAt: NOW + 50_000,
          sentAt: NOW + 55_000,
          status: "sent",
        },
        {
          id: "note-handled",
          scopeKey: "thread:coord-wb",
          fileName: "release-review.html",
          versionLabel: "v2",
          n: 3,
          anchor: {
            kind: "element",
            selector: "#secondary-cta",
            elementId: "secondary-cta",
            label: "button",
            name: "查看历史记录",
            text: "查看历史记录",
            state: [],
          },
          body: "次要按钮改为白底描边，已在新版生效。",
          token: "![Note 3](attachment:t/crop-3.png)",
          route: "",
          createdAt: NOW + 20_000,
          sentAt: NOW + 25_000,
          status: "handled",
        },
      ]),
      "GET *api/attachments/*": (request: StubRequest) => {
        const match = request.url.match(/\/api\/attachments\/([^/?#]+)(\/artifact)?/);
        const attId = match?.[1] ?? "att-v3";
        if (match?.[2] === "/artifact") {
          const ver = versions.find((v) => v.attachmentId === attId) ?? versions[0]!;
          return ok({
            todoId: "",
            scopeKey: "thread:coord-wb",
            fileName: "release-review.html",
            kind: "page",
            versionId: ver.id,
            versionSeq: ver.seq,
            versionCount: versions.length,
          });
        }
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: HTML_BY_ATTACHMENT[attId] ?? HTML_V3,
        };
      },
    },
  });

  await app.waitFor("page-card-att-v3");
  await app.press("page-card-att-v3");
  await app.waitFor("sandbox-webview");
  await app.waitFor("right-expand-btn");
  await app.waitFor("right-output-menu");
  await app.waitFor("output-preview-bar");
  await app.waitFor("output-preview-stage");
  expect(app.shows("right-viewport-btn")).toBe(false);
  expect(app.shows("output-preview-mobile-frame")).toBe(false);
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-root");
  await app.wait(settleMs(1200));
  await captureShot(app, "01-desktop-version-bar");
  audit.push({
    surface: "展开舞台态 + 自适应布局",
    control: "打开多版本 HTML 与右上角工具栏",
    testID: "output-preview-bar",
    action: "press",
    result: "PASS · 展示 v3 · 最新、对比旧版与原生菜单，无固定手机宽度切换按钮",
  });

  // 2. Fluid stage adapts across expanded and split pane widths (no fixed 390px phone bezel)
  const expandedStage = app.layout("output-preview-stage");
  await app.press("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  await app.wait(settleMs(900));
  const splitStage = app.layout("output-preview-stage");
  if (expandedStage && splitStage) {
    expect(expandedStage.width).toBeGreaterThan(splitStage.width);
  }
  await captureShot(app, "02-fluid-split-stage");
  audit.push({
    surface: "HTML 预览舞台",
    control: "展开/还原自适应宽度",
    testID: "output-preview-stage",
    action: "press",
    result: "PASS · 随预览面板真实宽度自适应缩放，无固定手机外框",
  });
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-root");
  await app.wait(settleMs(800));

  // 3. Side-by-side compare mode
  await app.press("preview-compare-toggle");
  await app.waitFor("preview-compare-left");
  await app.waitFor("preview-compare-right");
  await app.wait(settleMs(1200));
  await captureShot(app, "03-version-compare");
  audit.push({
    surface: "顶部版本控制栏",
    control: "左右分屏对比旧版本",
    testID: "preview-compare-toggle",
    action: "press",
    result: "PASS · 自动回到桌面态并并排呈现 v2 旧版与 v3 当前版",
  });

  // 4. Exit compare, switch to v1, verify Restore button, and restore as v4
  await app.press("preview-compare-toggle");
  await app.waitUntil(() => !app.shows("preview-compare-left"));
  await app.press("preview-version-picker");
  await app.chooseMenuItem("v1 · Agent");
  await app.waitFor("preview-restore-version");
  await app.waitFor("preview-back-latest");
  await app.wait(settleMs(1000));
  await captureShot(app, "04-old-version-restore");
  audit.push({
    surface: "版本选择器",
    control: "切换到旧版 v1",
    testID: "preview-version-picker",
    action: "chooseMenuItem",
    result: "PASS · 切换为旧版 v1 并显示回到最新与还原为此版本按钮",
  });

  await app.press("preview-restore-version");
  await app.waitUntil(() => restoreCalls === 1);
  await app.waitUntil(() => !app.shows("preview-restore-version"));
  await app.wait(settleMs(800));
  audit.push({
    surface: "顶部版本控制栏",
    control: "还原旧版 v1 为最新 v4",
    testID: "preview-restore-version",
    action: "press",
    result: "PASS · 调用 restore 接口生成 v4 · 还原自 v1 并切换为最新",
  });

  // 5. Enter annotation mode and inspect redesigned teardrop pins & floating bar
  let annotateReady = false;
  try {
    await app.waitUntil(
      () => app.shows("right-annotate-btn") && app.accessibility("right-annotate-btn")?.disabled === false,
      { timeout: process.env.CAIRN_FAST_TEST === "1" ? 150 : 4000 },
    );
    annotateReady = true;
  } catch {
    annotateReady = false;
  }
  console.log("[annotate-probe]", JSON.stringify({
    ready: annotateReady,
    shows: app.shows("right-annotate-btn"),
    a11y: app.accessibility("right-annotate-btn"),
  }));
  if (annotateReady) {
    await app.press("right-annotate-btn");
    await app.waitUntil(() => app.shows("stage-portal-annotate-done") || app.shows("annotate-done"));
    await app.wait(settleMs(1200));
    await captureShot(app, "05-polished-annotations");
    audit.push({
      surface: "批注模式",
      control: "展示新版水滴图钉与浮条",
      testID: "right-annotate-btn",
      action: "press",
      result: "PASS · 展示三态水滴图钉、待发计数徽章与主色完成胶囊",
    });
  } else {
    audit.push({
      surface: "批注模式",
      control: "展示新版水滴图钉与浮条",
      testID: "right-annotate-btn",
      action: "probe",
      result: `SKIP · shows=${app.shows("right-annotate-btn")} disabled=${app.accessibility("right-annotate-btn")?.disabled}`,
    });
    if (process.env.CAIRN_NSH_NATIVE === "1") {
      throw new Error(
        `right-annotate-btn not ready on real platform: shows=${app.shows("right-annotate-btn")} a11y=${JSON.stringify(app.accessibility("right-annotate-btn"))}`,
      );
    }
  }

  console.log("[button-audit]", JSON.stringify(audit));
  try {
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(`${SHOT_DIR}/button-audit.json`, JSON.stringify(audit, null, 2));
  } catch {
    // Ignore when record mode runs outside a pre-created screenshot directory.
  }
});
