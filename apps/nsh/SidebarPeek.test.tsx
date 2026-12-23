import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const start = async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "网店", icon: "globe" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("project-row-p1");
  return app;
};

test("a hidden sidebar shows while the pointer is on the left edge and works from there", async () => {
  const app = await start();
  expect(app.shows("sidebar-peek-edge")).toBe(false);
  await app.press("sidebar-collapse-btn");
  await app.waitUntil(() => !app.shows("project-row-p1"));
  await app.hover("sidebar-peek-edge");
  await app.waitFor("sidebar-peek");
  await app.wait(400);
  expect(app.shows("sidebar-peek")).toBe(true);
  await app.press("project-open-p1");
  await app.wait(400);
  expect(app.shows("sidebar-peek")).toBe(true);
  await app.hover("composer-input");
  await app.waitUntil(() => !app.shows("sidebar-peek"));
});

test("passing over the edge shows nothing, and opening the sidebar ends the preview", async () => {
  const app = await start();
  await app.press("sidebar-collapse-btn");
  await app.waitUntil(() => !app.shows("project-row-p1"));
  await app.hover("sidebar-peek-edge");
  await app.hover("composer-input");
  await app.wait(400);
  expect(app.shows("sidebar-peek")).toBe(false);
  await app.hover("sidebar-peek-edge");
  await app.waitFor("sidebar-peek");
  await app.press("sidebar-expand-btn");
  await app.waitFor("sidebar-collapse-btn");
  expect(app.shows("sidebar-peek")).toBe(false);
  await app.press("sidebar-collapse-btn");
  await app.wait(400);
  expect(app.shows("sidebar-peek")).toBe(false);
});
