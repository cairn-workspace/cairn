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

test("left sidebar hides completed/archived tasks, folds up_next >3, and right panel splits 已完成 · N vs 已归档 · M", async () => {
  const todos = [
    { id: "coord-work", projectId: null, title: "整理季度发布节奏", phase: "building", section: "working", seqNum: 15, lastRunAt: NOW - 60_000, phaseAt: NOW - 60_000 },
    { id: "coord-wait", projectId: null, title: "确认上线审批单", phase: "needs_input", section: "needs_input", seqNum: 14, lastRunAt: NOW - 120_000, phaseAt: NOW - 120_000 },
    { id: "coord-up-1", projectId: null, title: "梳理待办一", phase: "queued", section: "up_next", seqNum: 13, lastRunAt: NOW - 150_000, phaseAt: NOW - 150_000 },
    { id: "coord-up-2", projectId: null, title: "梳理待办二", phase: "queued", section: "up_next", seqNum: 12, lastRunAt: NOW - 160_000, phaseAt: NOW - 160_000 },
    { id: "coord-up-3", projectId: null, title: "梳理待办三", phase: "queued", section: "up_next", seqNum: 11, lastRunAt: NOW - 170_000, phaseAt: NOW - 170_000 },
    { id: "coord-up-4", projectId: null, title: "梳理待办四", phase: "queued", section: "up_next", seqNum: 10, lastRunAt: NOW - 180_000, phaseAt: NOW - 180_000 },
    { id: "coord-done-1", projectId: null, title: "同步周会纪要", phase: "done", section: "resolved", seqNum: 9, lastRunAt: NOW - 300_000, phaseAt: NOW - 300_000 },
    { id: "p1-work", projectId: "p1", title: "修复侧边栏折叠态", phase: "building", section: "working", seqNum: 8, lastRunAt: NOW - 90_000, phaseAt: NOW - 90_000 },
    { id: "p1-merged-1", projectId: "p1", title: "合并发布分支", phase: "merged", section: "", seqNum: 7, lastRunAt: NOW - 400_000, phaseAt: NOW - 400_000 },
    { id: "p1-closed-1", projectId: "p1", title: "关闭旧需求单", phase: "closed", section: "closed", seqNum: 6, lastRunAt: NOW - 500_000, phaseAt: NOW - 500_000 },
    { id: "p2-work", projectId: "p2", title: "更新接口文档", phase: "building", section: "working", seqNum: 4, lastRunAt: NOW - 150_000, phaseAt: NOW - 150_000 },
    { id: "p2-up-1", projectId: "p2", title: "补充示例一", phase: "queued", section: "up_next", seqNum: 3, lastRunAt: NOW - 200_000, phaseAt: NOW - 200_000 },
    { id: "p2-up-2", projectId: "p2", title: "补充示例二", phase: "queued", section: "up_next", seqNum: 2, lastRunAt: NOW - 210_000, phaseAt: NOW - 210_000 },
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
          archivedTodos: [
            { id: "p1-arch-1", projectId: "p1", title: "历史归档记录", phase: "done", section: "archived", archivedAt: NOW - 600_000, seqNum: 5, lastRunAt: NOW - 600_000, phaseAt: NOW - 600_000 },
          ],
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

  await app.waitFor("worker-row-coord-wait");
  await app.waitFor("worker-row-coord-work");
  await app.waitFor("worker-row-p1-work");
  await app.press("project-fold-p2");
  await app.waitFor("worker-row-p2-work");
  await app.waitFor("worker-row-p2-up-1");
  await app.waitFor("worker-row-p2-up-2");
  await app.waitFor("sidebar-up-next-toggle-coordinator");

  expect(app.layout("worker-row-coord-wait")!.y).toBeLessThan(app.layout("worker-row-coord-work")!.y);
  expect(app.shows("worker-row-coord-done-1")).toBe(false);
  expect(app.shows("worker-row-p1-merged-1")).toBe(false);
  expect(app.shows("worker-row-p1-closed-1")).toBe(false);
  expect(app.shows("worker-row-p1-arch-1")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-coordinator")).toBe(false);
  expect(app.shows("sidebar-completed-toggle-p1")).toBe(false);
  expect(app.shows("sidebar-up-next-toggle-p2")).toBe(false);
  expect(app.shows("worker-row-coord-up-1")).toBe(false);
  expect(app.texts()).toContain("待开始 · 4");
  expect(app.texts().some((line) => line.includes("已完成 ·"))).toBe(false);

  await app.wait(600);
  await maybeShoot(app, "01-sidebar-active-and-upnext-fold");

  await app.press("sidebar-up-next-toggle-coordinator");
  await app.waitFor("worker-row-coord-up-1");
  await app.waitFor("worker-row-coord-up-4");

  await app.press("right-toggle-btn");
  await app.waitFor("tasks-section-resolved");
  await app.waitFor("tasks-section-archived");
  expect(app.shows("task-row-coord-done-1")).toBe(false);
  expect(app.shows("task-row-p1-arch-1")).toBe(false);
  expect(app.texts()).toContain("已完成 · 2");
  expect(app.texts()).toContain("已归档 · 2");
  expect(app.texts()).not.toContain("已解决");

  await app.wait(600);
  await maybeShoot(app, "02-right-panel-history-collapsed");

  await app.press("tasks-section-resolved");
  await app.waitFor("task-row-coord-done-1");
  await app.waitFor("task-row-p1-merged-1");
  expect(app.shows("task-row-p1-arch-1")).toBe(false);

  await app.press("tasks-section-archived");
  await app.waitFor("task-row-p1-closed-1");
  await app.waitFor("task-row-p1-arch-1");
  expect(app.layout("task-row-p1-arch-1")!.y).toBeLessThan(app.layout("task-row-p1-closed-1")!.y);
  const archivedTexts = app.texts().map((line) => line.replace(/^\u200e/, ""));
  const archivedStart = archivedTexts.indexOf("已归档 · 2");
  expect(archivedStart).toBeGreaterThanOrEqual(0);
  const archivedSectionTexts = archivedTexts.slice(archivedStart + 1);
  expect(archivedSectionTexts).not.toContain("cairn · 已归档");
  expect(archivedSectionTexts).not.toContain("cairn · 已完成");
  expect(archivedSectionTexts.some((line) => /^cairn · (?:10|11) 分钟前$/.test(line))).toBe(true);
  expect(archivedSectionTexts.some((line) => /^cairn · (?:8|9) 分钟前$/.test(line))).toBe(true);

  await app.scroll("tasks-tab", 600);
  await app.wait(600);
  await maybeShoot(app, "03-right-panel-history-expanded");

  await app.press("task-row-p1-arch-1");
  await app.waitFor("task-thread-tab-p1-arch-1");
});
