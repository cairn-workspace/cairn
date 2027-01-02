import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { setLocale } from "../src/i18n";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { open } from "./open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const settleMs = (ms: number) => (process.env.CAIRN_FAST_TEST === "1" ? Math.min(ms, 40) : ms);
const NOW = Date.now() - 120_000;

const PREVIEW_CARD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1d4ed8"/>
    </linearGradient>
  </defs>
  <rect width="640" height="400" rx="24" fill="url(#bg)"/>
  <rect x="44" y="42" width="132" height="28" rx="14" fill="rgba(255,255,255,0.18)"/>
  <text x="110" y="61" font-family="-apple-system, sans-serif" font-size="14" font-weight="600" fill="#fff" text-anchor="middle">MediaViewer</text>
  <text x="44" y="122" font-family="-apple-system, sans-serif" font-size="30" font-weight="700" fill="#fff">图片附件独立全屏预览</text>
  <text x="44" y="158" font-family="-apple-system, sans-serif" font-size="16" fill="rgba(255,255,255,0.82)">不进入右侧分屏栏，点击后弹出 MediaViewer 浮层</text>
  <rect x="44" y="200" width="170" height="142" rx="18" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.2)"/>
  <text x="68" y="242" font-family="-apple-system, sans-serif" font-size="15" fill="rgba(255,255,255,0.72)">HTML 工作台</text>
  <text x="68" y="294" font-family="-apple-system, sans-serif" font-size="38" font-weight="700" fill="#38bdf8">480px</text>
  <rect x="235" y="200" width="170" height="142" rx="18" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.2)"/>
  <text x="259" y="242" font-family="-apple-system, sans-serif" font-size="15" fill="rgba(255,255,255,0.72)">过渡时长</text>
  <text x="259" y="294" font-family="-apple-system, sans-serif" font-size="38" font-weight="700" fill="#818cf8">180ms</text>
  <rect x="426" y="200" width="170" height="142" rx="18" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.2)"/>
  <text x="450" y="242" font-family="-apple-system, sans-serif" font-size="15" fill="rgba(255,255,255,0.72)">版本请求</text>
  <text x="450" y="294" font-family="-apple-system, sans-serif" font-size="38" font-weight="700" fill="#34d399">1 次</text>
</svg>`;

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
    padding: 20px 22px 84px;
  }
  .sheet { max-width: 820px; margin: 0 auto; }
  .hero {
    background: ${opts.heroGrad};
    color: #fff;
    border-radius: 16px;
    padding: 20px 24px;
    margin-bottom: 14px;
  }
  .eyebrow { display: inline-block; padding: 2px 9px; border-radius: 999px; background: rgba(255,255,255,0.18); font-size: 11px; font-weight: 600; margin-bottom: 8px; }
  h1 { font-size: 20px; font-weight: 600; letter-spacing: -0.02em; margin-bottom: 6px; }
  .hero p { font-size: 13px; opacity: 0.92; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 14px; }
  .kpi { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px 14px; }
  .kpi label { display: block; font-size: 11px; color: #64748b; margin-bottom: 4px; }
  .kpi strong { font-size: 20px; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; }
  .kpi small { display: block; font-size: 11px; color: ${opts.accent}; margin-top: 2px; font-weight: 500; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 14px 16px; }
  .card h2 { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
  .note { font-size: 12px; color: #64748b; }
  @media (max-width: 480px) {
    body { padding: 14px 14px 72px; }
    .hero { padding: 16px 18px; border-radius: 14px; }
    h1 { font-size: 18px; }
    .kpis { grid-template-columns: 1fr; gap: 8px; }
    .kpi { display: flex; align-items: center; justify-content: space-between; padding: 11px 14px; }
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
      <div class="kpi"><label>版本对比使用率</label><strong>${opts.kpi2}</strong><small>免重发多份 HTML</small></div>
      <div class="kpi"><label>批注闭环率</label><strong>${opts.kpi3}</strong><small>水滴图钉三态清晰</small></div>
    </div>
    <div class="card">
      <h2>过渡与布局说明</h2>
      <p class="note">${opts.note}</p>
    </div>
  </div>
</body>
</html>`;

const HTML_V1 = makeVersionHtml({
  badge: "v1 · 初始草稿",
  title: "发布评审仪表盘（旧版）",
  subtitle: "第一版采用暖橙色视觉与固定排版。",
  heroGrad: "linear-gradient(135deg, #7c2d12 0%, #c2410c 100%)",
  accent: "#c2410c",
  kpi1: "640",
  kpi2: "12%",
  kpi3: "54%",
  note: "v1 草稿：在 480px 默认分屏下查看旧版时，顶部控制条自动切换为紧凑文案。",
});

const HTML_V2 = makeVersionHtml({
  badge: "v2 · 中间迭代",
  title: "发布评审仪表盘（迭代版）",
  subtitle: "第二版切换为中性石板蓝并补充基础间距。",
  heroGrad: "linear-gradient(135deg, #1e293b 0%, #334155 100%)",
  accent: "#0f766e",
  kpi1: "980",
  kpi2: "38%",
  kpi3: "76%",
  note: "v2 迭代：左右分屏对比默认拿 v2 与 v3 并排展示。",
});

const HTML_V3 = makeVersionHtml({
  badge: "v3 · 最新定稿",
  title: "发布评审仪表盘（响应式定稿）",
  subtitle: "支持随面板宽度自适应、左右旧版对比、一键还原历史版本与平滑面板过渡。",
  heroGrad: "linear-gradient(135deg, #0f172a 0%, #1d4ed8 100%)",
  accent: "#2563eb",
  kpi1: "1,482",
  kpi2: "74%",
  kpi3: "93%",
  note: "v3 定稿：切换任务、Markdown、自适应宽度缩放、放大舞台和左右对比时均使用平滑过渡。",
});

const HTML_BY_ATTACHMENT: Record<string, string> = {
  "att-v1": HTML_V1,
  "att-v2": HTML_V2,
  "att-v3": HTML_V3,
};

const MARKDOWN_NOTES = `# 发布说明（Markdown 预览）

- Markdown 预览页走右侧栏 \`MarkdownPreviewPane\`
- **不显示** HTML 专属的手机快切、版本对比栏和 \`···\` 页面菜单
- 与 HTML 共享右侧栏 \`480px\` 默认阅读宽度
`;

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

test("right panel transitions smoothly across HTML, Tasks, Markdown, fluid resize, compare, zoom, and MediaViewer", async () => {
  setLocale("zh-CN");
  let versionsFetches = 0;
  const versions = [
    {
      id: "ver-3",
      todoId: "",
      fileName: "release-review.html",
      seq: 3,
      attachmentId: "att-v3",
      sizeBytes: HTML_V3.length,
      source: "agent" as const,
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
      source: "agent" as const,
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
      source: "agent" as const,
      restoredFromSeq: null,
      createdAt: NOW,
    },
  ];

  const bootstrapBody = {
    teamId: "team-tr",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [
      { id: "t-demo", projectId: "p1", title: "验收右侧栏过渡动画", phase: "building", section: "working", seqNum: 1 },
    ],
    machines: [],
    chiefThreads: [{ id: "coord-tr", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-tr" },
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
            content: "帮我演示 HTML、Markdown、图片在不同面板间的切换动画。",
            createdAt: NOW,
          },
          {
            id: "a1",
            role: "assistant",
            content: "多版本 HTML 预览页：\n\n![release-review.html](attachment:t/att-v3.html)",
            createdAt: NOW + 10_000,
          },
          {
            id: "a2",
            role: "assistant",
            content: "Markdown 说明文档（非 HTML 右侧栏）：\n\n![notes.md](attachment:t/att-md-1.md)",
            createdAt: NOW + 20_000,
          },
          {
            id: "a3",
            role: "assistant",
            content: "图片附件（走全屏 MediaViewer，不进右侧栏）：\n\n![design-preview.png](attachment:t/att-img-1.png)",
            createdAt: NOW + 30_000,
          },
        ],
      }),
      "GET *api/oar/sessions*": ok({ sessions: [] }),
      "GET *api/todos/*/design": ok({ pages: [] }),
      "GET *api/threads/*/design/*/versions": () => {
        versionsFetches += 1;
        return ok(versions);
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
      "GET *api/teams/*/artifact-notes": ok([]),
      "GET *api/attachments/*": (request: StubRequest) => {
        const match = request.url.match(/\/api\/attachments\/([^/?#]+)(\/artifact)?/);
        const attId = match?.[1] ?? "att-v3";
        if (match?.[2] === "/artifact") {
          const ver = versions.find((v) => v.attachmentId === attId) ?? versions[0]!;
          return ok({
            todoId: "",
            scopeKey: "thread:coord-tr",
            fileName: "release-review.html",
            kind: "page",
            versionId: ver.id,
            versionSeq: ver.seq,
            versionCount: versions.length,
          });
        }
        if (attId === "att-md-1") {
          return {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
            body: MARKDOWN_NOTES,
          };
        }
        if (attId === "att-img-1") {
          return {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
            body: PREVIEW_CARD_SVG,
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: HTML_BY_ATTACHMENT[attId] ?? HTML_V3,
        };
      },
    },
  });

  // 1. Initial conversation with right panel collapsed.
  await app.waitFor("page-block-att-v3");
  await app.waitFor("reply-file-att-md-1");
  await app.waitFor("message-image-att-img-1");
  await app.wait(settleMs(1400));

  // 2. A page opens over the stage; back beside the chat it is the 480px right workbench.
  await app.press("id:page-block-att-v3 >> page-block-open");
  await app.waitFor("sandbox-webview");
  await app.waitFor("stage-portal-root");
  await app.press("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  await app.waitFor("right-output-menu");
  await app.waitFor("output-preview-bar");
  await app.waitFor("output-preview-stage");
  expect(app.shows("right-viewport-btn")).toBe(false);
  expect(app.shows("output-preview-mobile-frame")).toBe(false);
  await app.wait(settleMs(1100));
  const panelBox = app.layout("right-panel");
  if (panelBox) expect(panelBox.width).toBeGreaterThanOrEqual(475);
  await captureShot(app, "01-split-html-workbench");

  // 3. Switch HTML -> Tasks tab (RightToolbar shrinks, RightTabTrack widens).
  await app.press("任务");
  await app.waitFor("tasks-tab");
  await app.waitUntil(() => !app.shows("right-output-menu"));
  await app.wait(settleMs(1000));
  await captureShot(app, "02-switch-to-tasks");

  // 4. Open Markdown preview (shares right panel, hides HTML toolbar & version bar).
  await app.press("reply-file-att-md-1");
  await app.waitFor("markdown-preview-pane");
  expect(app.shows("right-output-menu")).toBe(false);
  expect(app.shows("output-preview-bar")).toBe(false);
  await app.wait(settleMs(1000));
  await captureShot(app, "03-switch-to-markdown");

  // 5. Switch Markdown -> HTML tab (RightToolbar expands back smoothly).
  await app.press("release-review.html");
  await app.waitFor("sandbox-webview");
  await app.waitFor("right-output-menu");
  await app.wait(settleMs(900));

  // 6. Expand right panel to full fluid stage with StageCoordinatorPortal.
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-root");
  await app.waitFor("output-preview-stage");
  await app.wait(settleMs(1100));
  await captureShot(app, "04-expanded-fluid-stage");

  // 8. Toggle side-by-side compare on and back off.
  await app.press("preview-compare-toggle");
  await app.waitFor("preview-compare-left");
  await app.waitFor("preview-compare-right");
  await app.wait(settleMs(1200));
  await app.press("preview-compare-toggle");
  await app.waitUntil(() => !app.shows("preview-compare-left"));
  await app.wait(settleMs(900));

  // 9. Restore expanded stage back to 480px split pane.
  await app.press("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  await app.wait(settleMs(1000));

  // 10. Switch to old version v1 in 480px compact mode and verify no overflow.
  await app.press("preview-version-picker");
  await app.chooseMenuItem("v1 · Agent");
  await app.waitFor("preview-restore-version");
  await app.waitFor("preview-back-latest");
  await app.wait(settleMs(1100));
  const barBox = app.layout("output-preview-bar");
  const restoreBox = app.layout("preview-restore-version");
  const backBox = app.layout("preview-back-latest");
  if (barBox && restoreBox && backBox) {
    expect(restoreBox.x + restoreBox.width).toBeLessThanOrEqual(barBox.x + barBox.width + 2);
    expect(backBox.x + backBox.width).toBeLessThanOrEqual(barBox.x + barBox.width + 2);
  }
  await captureShot(app, "05-split-old-version-compact");

  // 11. Zoom out twice then reset to 100%.
  await app.keyboard.press("mod+minus");
  await app.wait(settleMs(700));
  await app.keyboard.press("mod+minus");
  await app.wait(settleMs(700));
  await app.keyboard.press("mod+0");
  await app.wait(settleMs(800));

  // 12. Collapse right panel smoothly.
  await app.press("right-close-btn");
  await app.waitUntil(() => !app.shows("right-expand-btn"));
  await app.wait(settleMs(1000));

  // 13. Click image attachment -> opens full-screen MediaViewer (outside right panel), then close.
  await app.press("message-image-att-img-1");
  await app.waitFor("media-viewer");
  await app.wait(settleMs(1000));
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("media-viewer"));
  await app.wait(settleMs(400));

  expect(versionsFetches).toBe(1);

  try {
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(`${SHOT_DIR}/transitions-done.json`, JSON.stringify({ ok: true }));
  } catch {
    // Ignore when record mode runs outside a pre-created screenshot directory.
  }
});
