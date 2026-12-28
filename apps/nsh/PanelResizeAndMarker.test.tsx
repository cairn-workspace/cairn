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

test("dragging sidebar handle past collapse threshold closes sidebar and reopening restores expanded width", async () => {
  const app = await open("App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: SIGNED_IN,
    network: NETWORK,
  });

  await app.waitFor("sidebar-collapse-btn");
  await app.drag("调整面板宽度", { x: 40 });
  await new Promise((done) => setTimeout(done, 100));
  const widened = app.layout("project-open-p1");
  expect(widened).toBeDefined();
  const expandedRight = widened!.x + widened!.width;

  await app.drag("调整面板宽度", { x: -240 });
  await app.waitFor("sidebar-expand-btn");
  await capture(app, "sidebar-drag-collapsed");

  await app.press("sidebar-expand-btn");
  await app.waitFor("sidebar-collapse-btn");
  await new Promise((done) => setTimeout(done, 260));
  const reopened = app.layout("project-open-p1");
  expect(reopened).toBeDefined();
  expect(Math.abs(reopened!.x + reopened!.width - expandedRight)).toBeLessThanOrEqual(24);
  await capture(app, "sidebar-reopened-restored");
});
