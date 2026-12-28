import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const NOW = Date.now();

test("iOS PhoneDrawer shares SidebarTaskTree and collapses completed tasks behind 已完成 · N", async () => {
  const todos = [
    { id: "coord-work", projectId: null, title: "整理季度发布节奏", phase: "building", section: "working", seqNum: 10, lastRunAt: NOW - 60_000, phaseAt: NOW - 60_000 },
    { id: "coord-done-1", projectId: null, title: "同步周会纪要", phase: "done", section: "resolved", seqNum: 9, lastRunAt: NOW - 300_000, phaseAt: NOW - 300_000 },
    { id: "coord-done-2", projectId: null, title: "汇总历史告警", phase: "done", section: "resolved", seqNum: 8, lastRunAt: NOW - 600_000, phaseAt: NOW - 600_000 },
    { id: "p1-work", projectId: "p1", title: "修复侧边栏折叠态", phase: "building", section: "working", seqNum: 7, lastRunAt: NOW - 90_000, phaseAt: NOW - 90_000 },
    { id: "p1-done-1", projectId: "p1", title: "清理过期缓存任务", phase: "done", section: "resolved", seqNum: 6, lastRunAt: NOW - 400_000, phaseAt: NOW - 400_000 },
    { id: "p2-work", projectId: "p2", title: "更新接口文档", phase: "building", section: "working", seqNum: 5, lastRunAt: NOW - 150_000, phaseAt: NOW - 150_000 },
  ];

  const app = await open("./App.tsx", {
    platform: "ios",
    colorScheme: "light",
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

  await app.waitFor("phone-home");
  await app.waitFor("phone-drawer-btn");
  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer");
  await app.waitFor("phone-drawer-worker-coord-work");
  await app.waitFor("phone-drawer-worker-p1-work");
  await app.waitFor("phone-drawer-worker-p2-work");
  await app.waitFor("sidebar-completed-toggle-coordinator");
  await app.waitFor("sidebar-completed-toggle-p1");

  expect(app.shows("phone-drawer-worker-coord-done-1")).toBe(false);
  expect(app.shows("phone-drawer-worker-p1-done-1")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-p2")).toBe(false);
  expect(app.layout("sidebar-completed-toggle-coordinator")!.height).toBeGreaterThanOrEqual(44);
  expect(app.layout("sidebar-completed-toggle-p1")!.height).toBeGreaterThanOrEqual(44);

  await app.wait(300);
  await app.screenshot("dist/nsh-screenshots/01-ios-drawer-collapsed.png").catch(() => undefined);

  await app.press("sidebar-completed-toggle-coordinator");
  await app.waitFor("phone-drawer-worker-coord-done-1");
  await app.waitFor("phone-drawer-worker-coord-done-2");
  await app.press("sidebar-completed-toggle-p1");
  await app.waitFor("phone-drawer-worker-p1-done-1");

  await app.wait(300);
  await app.screenshot("dist/nsh-screenshots/02-ios-drawer-expanded.png").catch(() => undefined);
});
