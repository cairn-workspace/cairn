import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("automations form supports searchable Where (Coordinator/projects/tasks), model, report place, and run limit (#7536)", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [
            { id: "p1", name: "cairn", icon: "rocket", color: "teal", group: null },
            { id: "p2", name: "infra", icon: "database", color: "blue", group: null },
          ],
          todos: [
            {
              id: "t1",
              projectId: "p1",
              title: "Fix login bug",
              phase: "in_progress",
              archivedAt: null,
            },
          ],
          machines: [{ id: "m-online", name: "MacBook Pro", online: true }],
          chiefThreads: [
            { id: "chief-1", projectId: null },
            { id: "thread-p1", projectId: "p1" },
          ],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/schedules?team=*": { status: 200, body: [] },
    },
  });

  await app.waitFor("sidebar-usage-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.waitFor("settings-nav-advanced");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-automations");
  await app.press("settings-nav-automations");
  await app.waitFor("settings-automations-section");
  await app.press("主分支为什么红了");
  await app.waitFor("automation-sheet");

  expect(app.shows("automation-where-search")).toBe(true);
  expect(app.shows("automation-where-note")).toBe(true);
  expect(app.shows("automation-report")).toBe(true);
  expect(app.shows("automation-model")).toBe(true);
  expect(app.shows("automation-limit")).toBe(true);
  await app.screenshot(`${SHOT_DIR}/01-automation-form-coordinator.png`).catch(() => undefined);

  await app.type("automation-where-search", "login");
  await app.waitFor("automation-where-option-t1");
  await app.press("automation-where-option-t1");
  expect(app.shows("继续此任务并在其中汇报。")).toBe(true);
  expect(app.shows("automation-report")).toBe(false);
  await app.screenshot(`${SHOT_DIR}/02-automation-form-task.png`).catch(() => undefined);

  await app.type("automation-where-search", "cairn");
  await app.waitFor("automation-where-option-p1");
  await app.press("automation-where-option-p1");
  expect(app.shows("在此项目中运行并在其对话中汇报。")).toBe(true);
  expect(app.shows("automation-report")).toBe(true);
  await app.screenshot(`${SHOT_DIR}/03-automation-form-project.png`).catch(() => undefined);
});
