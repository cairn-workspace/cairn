import { expect, open, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const NOW = Date.now();

test("iOS PhoneDrawer shares SidebarTaskTree, removes completed/archived tasks, and collapses >3 up_next behind 待开始 · N", async () => {
  const todos = [
    { id: "coord-work", projectId: null, title: "整理季度发布节奏", phase: "building", section: "working", seqNum: 12, lastRunAt: NOW - 60_000, phaseAt: NOW - 60_000 },
    { id: "coord-up-1", projectId: null, title: "待开始一", phase: "queued", section: "up_next", seqNum: 11, lastRunAt: NOW - 100_000, phaseAt: NOW - 100_000 },
    { id: "coord-up-2", projectId: null, title: "待开始二", phase: "queued", section: "up_next", seqNum: 10, lastRunAt: NOW - 110_000, phaseAt: NOW - 110_000 },
    { id: "coord-up-3", projectId: null, title: "待开始三", phase: "queued", section: "up_next", seqNum: 9, lastRunAt: NOW - 120_000, phaseAt: NOW - 120_000 },
    { id: "coord-up-4", projectId: null, title: "待开始四", phase: "queued", section: "up_next", seqNum: 8, lastRunAt: NOW - 130_000, phaseAt: NOW - 130_000 },
    { id: "coord-done-1", projectId: null, title: "同步周会纪要", phase: "done", section: "resolved", seqNum: 7, lastRunAt: NOW - 300_000, phaseAt: NOW - 300_000 },
    { id: "p1-work", projectId: "p1", title: "修复侧边栏折叠态", phase: "building", section: "working", seqNum: 6, lastRunAt: NOW - 90_000, phaseAt: NOW - 90_000 },
    { id: "p1-done-1", projectId: "p1", title: "清理过期缓存任务", phase: "done", section: "resolved", seqNum: 5, lastRunAt: NOW - 400_000, phaseAt: NOW - 400_000 },
    { id: "p2-work", projectId: "p2", title: "更新接口文档", phase: "building", section: "working", seqNum: 4, lastRunAt: NOW - 150_000, phaseAt: NOW - 150_000 },
  ];

  const app = await open("../../App.tsx", {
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
  await app.waitFor("sidebar-up-next-toggle-coordinator");

  expect(app.shows("phone-drawer-worker-coord-done-1")).toBe(false);
  expect(app.shows("phone-drawer-worker-p1-done-1")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-coordinator")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-p1")).toBe(false);
  expect(app.shows("phone-drawer-worker-coord-up-1")).toBe(false);
  expect(app.layout("sidebar-up-next-toggle-coordinator")!.height).toBeGreaterThanOrEqual(44);

  await app.press("sidebar-up-next-toggle-coordinator");
  await app.waitFor("phone-drawer-worker-coord-up-1");
  await app.waitFor("phone-drawer-worker-coord-up-4");
});
