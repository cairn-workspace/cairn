import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  todos: [
    { id: "w1", title: "修复进度环闪烁", projectId: "p1", section: "running", phase: "running", lastRunAt: Date.now() - 60_000 },
  ],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

test("cold launch hydrates cached workspace and remembers last selected task before network settles", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: BOOTSTRAP,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "w1", projectId: "p1" },
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP, delay: 800 },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("sidebar", { timeout: 10000 });
  await app.waitFor("task-before-log", { timeout: 5000 });
  expect(app.shows("connecting")).toBe(false);
  expect(app.shows("task-before-log")).toBe(true);
  expect(app.texts().join(" ")).toContain("修复进度环闪烁");
});
