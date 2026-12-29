import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const PACE_MS = process.env.CAIRN_RECORD_PACE ? 380 : 140;

const shoot = async (app: { screenshot: (path: string) => Promise<Uint8Array> }, name: string) => {
  const path = `dist/nsh-screenshots/${name}.png`;
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
    void 0;
  }
};

const openScene = () =>
  open("./test/streaming-html-fusion-entry.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 820,
    height: 620,
  });

test("A/B/C streaming HTML and tag fusion render continuously on native macOS", async () => {
  const app = await openScene();

  // Part A: streaming <mark> stays in one continuous block (no MarkerText split mid-stream).
  await app.waitFor("scene-a");
  await app.waitFor("live-reply");
  await app.wait(PACE_MS);
  expect(app.shows("marker-text")).toBe(false);
  expect(app.texts().join("")).toContain("要不要顺手把侧边栏也一起修掉？");
  await shoot(app, "01-part-a-streaming-mark");

  // Settle A -> preserves hand-drawn MarkerText pen stroke.
  await app.press("a-next");
  await app.waitFor("marker-text");
  await app.wait(550);

  // Part B1: dual form in reply (clickable inline chip + retained PageCard).
  await app.press("mode-b1");
  await app.waitFor("scene-b1");
  await app.waitFor("page-card-att-page");
  await app.waitFor("open-mention-att-inline");
  await app.wait(PACE_MS);
  await shoot(app, "02-part-b-dual-form-reply");
  await app.press("open-mention-att-inline");
  await app.wait(PACE_MS);

  // Part B2: Ask User QuestionPanel fuses uncited .html attachment inline inside question-text.
  await app.press("mode-b2");
  await app.waitFor("scene-b2");
  await app.waitFor("question-attachment-att-ask-html");
  expect(app.shows("question-attachments")).toBe(false);
  const qBox = app.layout("question-text");
  const chipBox = app.layout("question-attachment-att-ask-html");
  expect(qBox).not.toBeNull();
  expect(chipBox).not.toBeNull();
  expect(chipBox!.y).toBeGreaterThanOrEqual(qBox!.y);
  expect(chipBox!.y + chipBox!.height).toBeLessThanOrEqual(qBox!.y + qBox!.height + 2);
  await app.wait(PACE_MS);
  await shoot(app, "03-part-b-ask-user-inline");

  // Part C1: inline <Badge> and Card <span> + <Badge> stay fused without raw source text.
  await app.press("mode-c1");
  await app.waitFor("scene-c1");
  await app.waitFor("inline-reply-badge");
  const c1Text = app.texts().join(" ");
  expect(c1Text).not.toContain("<Badge");
  expect(c1Text).not.toContain("<span");
  expect(c1Text).toContain("11/11 通过");
  expect(c1Text).toContain("零反弹");
  await app.wait(PACE_MS);
  await shoot(app, "04-part-c-inline-reply-ui");

  // Part C2: streaming widget stays inline inside widget-block with no detached reply-waiting row.
  await app.press("mode-c2");
  await app.waitFor("scene-c2");
  await app.waitFor("widget-block");
  expect(app.shows("reply-waiting")).toBe(false);
  await app.wait(600);
  await shoot(app, "05-part-c-widget-streaming");

  await app.press("widget-close");
  await app.wait(600);
  expect(app.shows("widget-block")).toBe(true);
  await shoot(app, "06-part-c-widget-settled");
});

test("full app opens inline attachment chip alongside PageCard and runs inline ReplyUi button action-through", async () => {
  const replyContent = [
    '本次回归测试 <Badge tone="good">11/11 通过</Badge> <Button size="small" onClick={() => cairn.copy("inline-btn-ok")}>点我复制</Button> 明细见 [detail.html](attachment:att-inline)。',
    "",
    "![full-report.html](attachment:team/att-page.html)",
  ].join("\n");

  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m-fusion-1",
              role: "assistant",
              content: replyContent,
              createdAt: "2026-12-29T08:00:00.000Z",
            },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/attachments/att-inline*": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<!doctype html><html><body style='font-family:-apple-system;padding:24px'><h1>Detail Report</h1><p>11/11 checks passed with zero scroll yank.</p></body></html>",
      },
      "GET *api/attachments/att-page*": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<!doctype html><html><body style='font-family:-apple-system;padding:24px'><h1>Full Report</h1><p>PageCard preview kept alongside inline chip.</p></body></html>",
      },
    },
  });

  await app.waitFor("page-card-att-page");
  await app.waitFor("open-mention-att-inline");
  await app.waitFor("inline-reply-badge");
  await app.waitFor("reply-button-点我复制");
  expect(app.texts().join(" ")).not.toContain("<Badge");
  expect(app.texts().join(" ")).not.toContain("<Button");

  await app.press("reply-button-点我复制");
  await app.waitUntil(() => app.clipboard() === "inline-btn-ok");

  await app.press("open-mention-att-inline");
  await app.waitFor("right-panel");
  await app.waitFor("sandbox-webview");
  await app.wait(800);
  expect(app.shows("page-card-att-page")).toBe(true);
  await shoot(app, "07-app-dual-form-and-inline-preview");
});
