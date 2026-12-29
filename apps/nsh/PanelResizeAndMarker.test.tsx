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

test("sidebar stops at 220px min width without drag-collapse and right-tab-track stays inside right-panel", async () => {
  const app = await open("App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: NETWORK,
  });

  await app.waitFor("sidebar-collapse-btn");
  await app.drag("调整面板宽度", { x: -240 });
  await new Promise((done) => setTimeout(done, 180));
  expect(app.shows("sidebar-collapse-btn")).toBe(true);
  expect(app.shows("sidebar-search-btn")).toBe(true);
  const actions = app.layout("sidebar-actions");
  expect(actions).toBeDefined();
  expect(actions!.x + actions!.width).toBeGreaterThanOrEqual(200);

  await app.keyboard.press("mod+t");
  await app.waitFor("right-panel");
  await app.waitFor("right-tab-track");
  await new Promise((done) => setTimeout(done, 260));

  const panel = app.layout("right-panel")!;
  const track = app.layout("right-tab-track")!;
  expect(panel.width).toBeGreaterThanOrEqual(280);
  expect(track.x).toBeGreaterThanOrEqual(panel.x);
  expect(track.x + track.width).toBeLessThanOrEqual(panel.x + panel.width);
  await capture(app, "panel-bounds-and-track-sync");
});
