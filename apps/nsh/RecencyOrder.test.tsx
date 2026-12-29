import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const NOW = Date.now();
const ONE_HOUR_AGO = NOW - 3_600_000;
const SEVEN_HOURS_AGO = NOW - 7 * 3_600_000;
const TWO_DAYS_AGO = NOW - 48 * 3_600_000;
const THREE_DAYS_AGO = NOW - 72 * 3_600_000;

function makeBootstrap() {
  // Intentionally ordered oldest-first (ascending seqNum) to mirror server bootstrap query.
  const todos = [
    { id: "res-old", projectId: "p1", title: "旧已解决事项", phase: "done", section: "resolved", seqNum: 1, lastRunAt: TWO_DAYS_AGO, phaseAt: TWO_DAYS_AGO },
    { id: "res-new", projectId: "p1", title: "新已解决事项", phase: "done", section: "resolved", seqNum: 2, lastRunAt: SEVEN_HOURS_AGO, phaseAt: SEVEN_HOURS_AGO },
    { id: "fail-old", projectId: "p1", title: "旧失败事项", phase: "failed", section: "failed", seqNum: 3, lastRunAt: TWO_DAYS_AGO, phaseAt: TWO_DAYS_AGO },
    { id: "fail-new", projectId: "p1", title: "新失败事项", phase: "failed", section: "failed", seqNum: 4, lastRunAt: SEVEN_HOURS_AGO, phaseAt: SEVEN_HOURS_AGO },
    { id: "wait-old", projectId: "p1", title: "旧待处理事项", phase: "needs_input", section: "needs_input", seqNum: 5, lastRunAt: TWO_DAYS_AGO, phaseAt: TWO_DAYS_AGO },
    { id: "wait-new", projectId: "p1", title: "新待处理事项", phase: "needs_input", section: "needs_input", seqNum: 6, lastRunAt: SEVEN_HOURS_AGO, phaseAt: SEVEN_HOURS_AGO },
    { id: "work-old", projectId: "p1", title: "旧进行中事项", phase: "building", section: "working", seqNum: 7, lastRunAt: TWO_DAYS_AGO, phaseAt: TWO_DAYS_AGO },
    { id: "work-new", projectId: "p1", title: "新进行中事项", phase: "building", section: "working", seqNum: 8, lastRunAt: SEVEN_HOURS_AGO, phaseAt: SEVEN_HOURS_AGO },
    { id: "coord-old", projectId: null, title: "旧总管事项", phase: "building", section: "working", seqNum: 9, lastRunAt: TWO_DAYS_AGO, phaseAt: TWO_DAYS_AGO },
    { id: "coord-new", projectId: null, title: "新总管事项", phase: "building", section: "working", seqNum: 10, lastRunAt: SEVEN_HOURS_AGO, phaseAt: SEVEN_HOURS_AGO },
  ];
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "rocket", baseBranch: "main" }],
    todos,
    archivedTodos: [
      { id: "arch-old", projectId: "p1", title: "旧归档事项", phase: "done", section: "archived", archivedAt: TWO_DAYS_AGO, seqNum: 11, lastRunAt: ONE_HOUR_AGO, phaseAt: ONE_HOUR_AGO },
      { id: "arch-new", projectId: "p1", title: "新归档事项", phase: "done", section: "archived", archivedAt: SEVEN_HOURS_AGO, seqNum: 12, lastRunAt: THREE_DAYS_AGO, phaseAt: THREE_DAYS_AGO },
    ],
    machines: [],
    chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
    coordinatorChief: { threadId: "chief-1" },
  };
}

test("desktop tasks panel, coordinator sidebar, project sidebar, and mentions sort newest-first", async () => {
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
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/*/memories": {
        status: 200,
        body: [
          { id: "mem-old", projectId: null, layer: "core", title: "旧记忆", content: "old", updatedAt: TWO_DAYS_AGO },
          { id: "mem-new", projectId: null, layer: "core", title: "新记忆", content: "new", updatedAt: SEVEN_HOURS_AGO },
        ],
      },
    },
  });

  await app.waitFor("worker-row-coord-new");
  await app.waitFor("worker-row-work-new");

  // Coordinator sidebar rows: newest above oldest.
  expect(app.layout("worker-row-coord-new")!.y).toBeLessThan(app.layout("worker-row-coord-old")!.y);
  // Project sidebar rows: newest above oldest.
  expect(app.layout("worker-row-work-new")!.y).toBeLessThan(app.layout("worker-row-work-old")!.y);
  expect(app.layout("worker-row-wait-new")!.y).toBeLessThan(app.layout("worker-row-wait-old")!.y);

  // Open right panel Tasks tab and expand resolved section.
  await app.press("right-toggle-btn");
  await app.waitFor("tasks-section-resolved");
  await app.press("tasks-section-resolved");
  await app.waitFor("task-row-res-new");
  await app.waitFor("task-row-res-old");
  await app.waitFor("tasks-section-archived");
  await app.press("tasks-section-archived");
  await app.waitFor("task-row-arch-new");
  await app.waitFor("task-row-arch-old");

  expect(app.layout("task-row-res-new")!.y).toBeLessThan(app.layout("task-row-res-old")!.y);
  expect(app.layout("task-row-arch-new")!.y).toBeLessThan(app.layout("task-row-arch-old")!.y);
  const taskTexts = app.texts().map((line) => line.replace(/^\u200e/, ""));
  expect(taskTexts).toContain("cairn · 7 小时前");
  expect(taskTexts).toContain("cairn · 2 天前");
  expect(taskTexts).not.toContain("cairn · 3 天前");
  expect(taskTexts).not.toContain("cairn · 已完成");
  expect(app.layout("task-row-fail-new")!.y).toBeLessThan(app.layout("task-row-fail-old")!.y);
  expect(app.layout("task-row-wait-new")!.y).toBeLessThan(app.layout("task-row-wait-old")!.y);
  expect(app.layout("task-row-work-new")!.y).toBeLessThan(app.layout("task-row-work-old")!.y);

  // Memory panel defensive newest-first ordering.
  await app.keyboard.press("alt+shift+mod+m");
  await app.waitFor("text:新记忆");
  await app.waitFor("text:旧记忆");
  expect(app.layout("text:新记忆")!.y).toBeLessThan(app.layout("text:旧记忆")!.y);

  // @ mentions list tasks newest-first.
  await app.type("composer-input", "@");
  await app.waitFor("composer-suggestions");
  await app.waitFor("id:composer-suggestions >> text:新总管事项");
  await app.waitFor("id:composer-suggestions >> text:旧总管事项");
  expect(app.layout("id:composer-suggestions >> text:新总管事项")!.y).toBeLessThan(
    app.layout("id:composer-suggestions >> text:旧总管事项")!.y,
  );
});

test("phone sessions sheet shows the 12 most recent sessions instead of the 12 oldest", async () => {
  const todos = Array.from({ length: 15 }, (_, idx) => {
    const seq = idx + 1;
    const at = NOW - (15 - idx) * 3_600_000;
    return {
      id: `sess-${seq}`,
      projectId: "p1",
      title: `会话任务 ${seq}`,
      phase: "done",
      section: "resolved",
      seqNum: seq,
      oarSessionId: `oar-${seq}`,
      lastRunAt: at,
      phaseAt: at,
    };
  });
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
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          todos,
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("phone-sessions");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  const lines = app.texts().map((line) => line.replace(/^\u200e/, ""));
  expect(lines).toContain("会话任务 15");
  expect(lines).toContain("会话任务 4");
  expect(lines).not.toContain("会话任务 1");
});
