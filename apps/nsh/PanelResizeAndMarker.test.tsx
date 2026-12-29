import { expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";

async function capture(app: { screenshot: (path: string) => Promise<Uint8Array> }, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
    void 0;
  }
}

const NOW = 1_766_900_000_000;

const MARKED_MESSAGES = [
  {
    id: "m-user-1",
    conversationId: "coord-1",
    role: "user",
    content: "昨晚的巡检报告帮我看一下",
    createdAt: new Date(NOW - 60_000).toISOString(),
  },
  {
    id: "m-asst-1",
    conversationId: "coord-1",
    role: "assistant",
    content: "已经整理好了五项检查结果。<mark>要不要改成有问题的才展开，通过的收成一行？</mark>",
    createdAt: new Date(NOW - 30_000).toISOString(),
  },
];

test("MarkerText stays visible and persistent across sidebar drag resize without flashing away", async () => {
  const app = await open("App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "GET *api/conversations/coord-1/messages*": {
        status: 200,
        body: { messages: MARKED_MESSAGES },
      },
    },
  });

  await app.waitFor("marker");
    await new Promise((done) => setTimeout(done, 450));
  expect(app.shows("marker")).toBe(true);
  expect(app.shows("marker-text")).toBe(true);
  await capture(app, "marker-resize-before");

  await app.drag("调整面板宽度", { x: 80 });
  await new Promise((done) => setTimeout(done, 150));
  expect(app.shows("marker")).toBe(true);
  expect(app.shows("marker-text")).toBe(true);
  await capture(app, "marker-resize-after");

  await app.drag("调整面板宽度", { x: -60 });
  await new Promise((done) => setTimeout(done, 150));
  expect(app.shows("marker")).toBe(true);
  expect(app.shows("marker-text")).toBe(true);
});

test("dragging sidebar to 180px keeps it open and hides search below 210px, then restores search when widened", async () => {
  const app = await open("App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: NETWORK,
  });

  await app.waitFor("sidebar-collapse-btn");
  await app.waitFor("sidebar-search-btn");
  await app.drag("调整面板宽度", { x: -120 });
  await app.wait(220);
  expect(app.shows("sidebar")).toBe(true);
  const narrowSidebar = app.layout("sidebar")!;
  const narrowActions = app.layout("sidebar-actions")!;
  expect(narrowSidebar.width).toBeGreaterThanOrEqual(178);
  expect(narrowSidebar.width).toBeLessThanOrEqual(205);
  expect(app.shows("sidebar-search-btn")).toBe(false);
  expect(narrowSidebar.x + narrowSidebar.width - (narrowActions.x + narrowActions.width)).toBeGreaterThanOrEqual(8);
  await capture(app, "panel-after-left-narrow");

  await app.drag("调整面板宽度", { x: 80 });
  await app.wait(220);
  const restoredSidebar = app.layout("sidebar")!;
  expect(restoredSidebar.width).toBeGreaterThanOrEqual(220);
  expect(app.shows("sidebar-search-btn")).toBe(true);
  await capture(app, "panel-after-left-restored");
});

test("right-tab-track stays flush inside RightPanel when widening, narrowing to 220px, expanding without sidebar, and collapsing", async () => {
  const app = await open("App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: NETWORK,
  });

  await app.waitFor("right-toggle-btn");
  await app.press("sidebar-collapse-btn");
  await app.wait(260);
  await app.press("right-toggle-btn");
  await app.waitFor("right-panel");
  await app.wait(300);

  await app.drag("调整面板宽度", { x: -220 });
  await app.wait(220);
  await app.press("sidebar-expand-btn");
  await app.wait(260);
  const widePanel = app.layout("right-panel")!;
  const wideTrack = app.layout("right-tab-track")!;
  const wideToolbar = app.layout("right-toolbar")!;
  expect(widePanel.width).toBeGreaterThan(500);
  expect(Math.abs(wideTrack.x - (widePanel.x + 10))).toBeLessThanOrEqual(2);
  expect(Math.abs(wideToolbar.x - (wideTrack.x + wideTrack.width) - 6)).toBeLessThanOrEqual(4);
  await capture(app, "panel-after-right-wide");

  await app.press("sidebar-collapse-btn");
  await app.wait(260);
  await app.drag("调整面板宽度", { x: 400 });
  await app.wait(220);
  expect(app.shows("right-panel")).toBe(true);
  await app.press("sidebar-expand-btn");
  await app.wait(260);
  const narrowPanel = app.layout("right-panel")!;
  const narrowTrack = app.layout("right-tab-track")!;
  expect(narrowPanel.width).toBeGreaterThanOrEqual(218);
  expect(narrowPanel.width).toBeLessThanOrEqual(230);
  expect(Math.abs(narrowTrack.x - (narrowPanel.x + 10))).toBeLessThanOrEqual(2);
  await capture(app, "panel-after-right-narrow");

  await app.press("sidebar-collapse-btn");
  await app.wait(260);
  await app.press("right-expand-btn");
  await app.wait(260);
  const expTrack = app.layout("right-tab-track")!;
  const expSidebarActions = app.layout("sidebar-actions")!;
  expect(expTrack.x).toBeGreaterThan(expSidebarActions.x + expSidebarActions.width);
  await capture(app, "panel-after-right-expanded-no-sidebar");

  await app.press("right-close-btn");
  await app.wait(260);
  expect(app.shows("right-panel")).toBe(false);
});
