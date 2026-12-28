import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const NOW = Date.now();

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported") && !msg.includes("No such file") && !msg.includes("ENOENT")) throw err;
  }
}

test("unified sidebar task tree collapses completed tasks by default across Coordinator and Projects", async () => {
  const todos = [
    { id: "coord-work", projectId: null, title: "整理季度发布节奏", phase: "building", section: "working", seqNum: 10, lastRunAt: NOW - 60_000, phaseAt: NOW - 60_000 },
    { id: "coord-wait", projectId: null, title: "确认上线审批单", phase: "needs_input", section: "needs_input", seqNum: 9, lastRunAt: NOW - 120_000, phaseAt: NOW - 120_000 },
    { id: "coord-done-1", projectId: null, title: "同步周会纪要", phase: "done", section: "resolved", seqNum: 8, lastRunAt: NOW - 300_000, phaseAt: NOW - 300_000 },
    { id: "coord-done-2", projectId: null, title: "汇总历史告警", phase: "done", section: "resolved", seqNum: 7, lastRunAt: NOW - 600_000, phaseAt: NOW - 600_000 },
    { id: "p1-work", projectId: "p1", title: "修复侧边栏折叠态", phase: "building", section: "working", seqNum: 6, lastRunAt: NOW - 90_000, phaseAt: NOW - 90_000 },
    { id: "p1-done-1", projectId: "p1", title: "清理过期缓存任务", phase: "done", section: "resolved", seqNum: 5, lastRunAt: NOW - 400_000, phaseAt: NOW - 400_000 },
    { id: "p1-done-2", projectId: "p1", title: "补齐回归测试", phase: "done", section: "resolved", seqNum: 4, lastRunAt: NOW - 700_000, phaseAt: NOW - 700_000 },
    { id: "p2-work", projectId: "p2", title: "更新接口文档", phase: "building", section: "working", seqNum: 3, lastRunAt: NOW - 150_000, phaseAt: NOW - 150_000 },
  ];

  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [
            { id: "p1", name: "cairn", icon: "rocket", baseBranch: "main" },
            { id: "p2", name: "docs", icon: "book", baseBranch: "main" },
          ],
          todos,
          machines: [],
          chiefThreads: [
            { id: "chief-1", projectId: null, title: "Main" },
            { id: "chief-p1", projectId: "p1", title: "cairn" },
            { id: "chief-p2", projectId: "p2", title: "docs" },
          ],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("worker-row-coord-work");
  await app.waitFor("worker-row-coord-wait");
  await app.waitFor("worker-row-p1-work");
  await app.press("project-fold-p2");
  await app.waitFor("worker-row-p2-work");
  await app.waitFor("sidebar-completed-toggle-coordinator");
  await app.waitFor("sidebar-completed-toggle-p1");

  expect(app.shows("worker-row-coord-done-1")).toBe(false);
  expect(app.shows("worker-row-coord-done-2")).toBe(false);
  expect(app.shows("worker-row-p1-done-1")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-p2")).toBe(false);
  expect(app.texts().filter((line) => line === "已完成 · 2").length).toBe(2);

  await app.wait(1200);
  await maybeShoot(app, "01-sidebar-collapsed");

  await app.press("sidebar-completed-toggle-coordinator");
  await app.waitFor("worker-row-coord-done-1");
  await app.waitFor("worker-row-coord-done-2");
  await app.press("sidebar-completed-toggle-p1");
  await app.waitFor("worker-row-p1-done-1");
  await app.waitFor("worker-row-p1-done-2");

  await app.wait(1200);
  await maybeShoot(app, "02-sidebar-expanded");

  await app.press("worker-row-coord-done-1");
  await app.wait(800);
  expect(app.shows("worker-row-coord-done-1")).toBe(true);

  await app.press("sidebar-completed-toggle-p1");
  await app.waitUntil(() => !app.shows("worker-row-p1-done-1"));
  await app.wait(800);
  await maybeShoot(app, "03-sidebar-selected-completed");
});
