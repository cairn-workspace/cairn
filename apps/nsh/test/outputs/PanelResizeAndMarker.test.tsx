import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";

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
  const app = await open("../../App.tsx", {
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

test("dragging sidebar stops at 220px with all 4 top buttons and single-line disk card", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: NETWORK,
  });

  await app.waitFor("sidebar-collapse-btn");
  await app.waitFor("sidebar-search-btn");
  await app.waitFor("disk-card");
  await app.drag("调整面板宽度", { x: -120 });
  await app.wait(220);
  expect(app.shows("sidebar")).toBe(true);
  expect(app.shows("sidebar-search-btn")).toBe(true);
  const narrowSidebar = app.layout("sidebar")!;
  const collapseBtn = app.layout("sidebar-collapse-btn")!;
  const narrowActions = app.layout("sidebar-actions")!;
  const diskCard = app.layout("disk-card")!;
  expect(narrowSidebar.width).toBeGreaterThanOrEqual(218);
  expect(narrowSidebar.width).toBeLessThanOrEqual(228);
  expect(narrowActions.x).toBeGreaterThan(collapseBtn.x + collapseBtn.width);
  expect(narrowSidebar.x + narrowSidebar.width - (narrowActions.x + narrowActions.width)).toBeGreaterThanOrEqual(8);
  expect(diskCard.height).toBeLessThanOrEqual(92);
  await capture(app, "panel-after-left-220");

  await app.drag("调整面板宽度", { x: 80 });
  await app.wait(220);
  const restoredSidebar = app.layout("sidebar")!;
  expect(restoredSidebar.width).toBeGreaterThanOrEqual(260);
  expect(app.shows("sidebar-search-btn")).toBe(true);
  await capture(app, "panel-after-left-restored");
});

test("right-tab-track stays flush inside RightPanel when widening, narrowing to 280px, expanding without sidebar, and collapsing", async () => {
  const app = await open("../../App.tsx", {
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
  expect(narrowPanel.width).toBeGreaterThanOrEqual(278);
  expect(narrowPanel.width).toBeLessThanOrEqual(288);
  expect(Math.abs(narrowTrack.x - (narrowPanel.x + 10))).toBeLessThanOrEqual(2);
  await capture(app, "panel-after-right-280");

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

test("at 280px right width, long model names truncate cleanly without clipping send or mic buttons", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: {
      ...NETWORK,
      "GET *api/oar/sessions/*/model*": {
        status: 200,
        body: { next: { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high" } },
      },
    },
  });

  await app.waitFor("right-toggle-btn");
  await app.press("sidebar-collapse-btn");
  await app.wait(260);
  await app.press("right-toggle-btn");
  await app.waitFor("right-panel");
  await app.wait(260);

  await app.drag("调整面板宽度", { x: 200 });
  await app.wait(220);
  const panel = app.layout("right-panel")!;
  expect(panel.width).toBeGreaterThanOrEqual(278);
  expect(panel.width).toBeLessThanOrEqual(288);

  await app.waitFor("task-row-t-merge");
  await app.press("task-row-t-merge");
  await app.waitFor("task-thread-composer-bar");
  await app.waitFor("task-model-picker-trigger");
  await app.waitUntil(() => app.shows("task-thread-talk-btn") || app.shows("task-thread-send-btn"));
  await app.waitFor("task-thread-menu-btn");
  await app.wait(300);

  const taskBar = app.layout("task-thread-composer-bar")!;
  const taskMenu = app.layout("task-thread-menu-btn")!;
  const taskPicker = app.layout("task-model-picker-trigger")!;
  const taskPrimaryId = app.shows("task-thread-talk-btn") ? "task-thread-talk-btn" : "task-thread-send-btn";
  const taskPrimary = app.layout(taskPrimaryId)!;
  expect(taskPrimary.x + taskPrimary.width).toBeLessThanOrEqual(taskBar.x + taskBar.width + 1);
  expect(taskPrimary.x + taskPrimary.width).toBeLessThanOrEqual(panel.x + panel.width);
  expect(taskPicker.x).toBeGreaterThanOrEqual(taskMenu.x + taskMenu.width - 1);
  if (app.shows("task-thread-mic-btn")) {
    const taskMic = app.layout("task-thread-mic-btn")!;
    expect(taskMic.x + taskMic.width).toBeLessThanOrEqual(taskPrimary.x + 1);
    expect(taskPicker.x + taskPicker.width).toBeLessThanOrEqual(taskMic.x + 1);
  } else {
    expect(taskPicker.x + taskPicker.width).toBeLessThanOrEqual(taskPrimary.x + 1);
  }
  await capture(app, "panel-after-task-thread-280");

  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-option-side-chat");
  await app.press("new-tab-option-side-chat");
  await app.waitFor("side-chat-composer-bar");
  await app.waitFor("side-chat-model-picker-trigger");
  await app.waitUntil(() => app.shows("side-chat-talk-btn") || app.shows("side-chat-send-btn"));
  await app.wait(220);

  const sideBar = app.layout("side-chat-composer-bar")!;
  const sidePicker = app.layout("side-chat-model-picker-trigger")!;
  const sidePrimaryId = app.shows("side-chat-talk-btn") ? "side-chat-talk-btn" : "side-chat-send-btn";
  const sidePrimary = app.layout(sidePrimaryId)!;
  expect(sidePrimary.x + sidePrimary.width).toBeLessThanOrEqual(sideBar.x + sideBar.width + 1);
  expect(sidePrimary.x + sidePrimary.width).toBeLessThanOrEqual(panel.x + panel.width);
  if (app.shows("side-chat-mic-btn")) {
    const sideMic = app.layout("side-chat-mic-btn")!;
    expect(sideMic.x + sideMic.width).toBeLessThanOrEqual(sidePrimary.x + 1);
    expect(sidePicker.x + sidePicker.width).toBeLessThanOrEqual(sideMic.x + 1);
  } else {
    expect(sidePicker.x + sidePicker.width).toBeLessThanOrEqual(sidePrimary.x + 1);
  }
  await capture(app, "panel-after-side-chat-280");

  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-option-computers");
  await app.press("new-tab-option-computers");
  await app.waitFor("computer-machine-m1");
  await app.wait(220);
  await capture(app, "panel-after-computers-280");
});
