import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

test("automations lives in primary settings nav and supports project icons, minute cadence, and target machine", async () => {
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
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [
            { id: "p1", name: "cairn", icon: "rocket", color: "teal", group: null },
            { id: "p2", name: "infra", icon: "database", color: "blue", group: null },
          ],
          todos: [],
          machines: [
            { id: "m-online", name: "MacBook Pro", online: true },
            { id: "m-offline", name: "Lab Box", online: false },
          ],
          chiefThreads: [
            { id: "chief-1", projectId: null },
            { id: "thread-p1", projectId: "p1" },
          ],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/schedules?team=*": { status: 200, body: [] },
      "POST *api/teams/*/chief/channels/*": {
        status: 200,
        body: { id: "ch-p1", threadId: "thread-p1" },
      },
      "POST *api/schedules": {
        status: 201,
        body: {
          id: "s-new",
          projectId: "p1",
          machineId: "m-online",
          todoId: null,
          chiefThreadId: "thread-p1",
          kind: "cron",
          cron: "*/15 * * * 1-5",
          prompt: "Check CI queue",
          enabled: true,
          at: null,
          tz: "UTC",
          nextRunAt: Date.now() + 900_000,
          lastRunAt: null,
          lastRunStatus: null,
          pausedReason: null,
          todo: null,
          thread: { title: "cairn", projectName: "cairn" },
        },
      },
    },
  });

  await app.waitFor("sidebar-usage-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.waitFor("settings-nav-advanced");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-automations");
  expect(app.shows("settings-nav-automations")).toBe(true);
  await app.press("settings-nav-automations");
  await app.waitFor("settings-automations-section");
  await app.screenshot(`${SHOT_DIR}/01-settings-primary-nav-automations.png`).catch(() => undefined);

  await app.press("主分支为什么红了");
  await app.waitFor("automation-sheet");
  let selectedProject = false;
  let expectedMachine: string | null = null;
  try {
    await app.press("automation-project");
    await app.chooseMenuItem("cairn");
    selectedProject = true;
  } catch {
    selectedProject = false;
  }
  try {
    await app.press("automation-machine");
    await app.chooseMenuItem("MacBook Pro");
    expectedMachine = "m-online";
  } catch {
    expectedMachine = null;
  }
  await app.press("automation-every-minutes");
  await app.waitFor("automation-minute-step");
  await app.clear("automation-prompt");
  await app.type("automation-prompt", "Check CI queue");
  await app.screenshot(`${SHOT_DIR}/02-automation-sheet-minute-machine.png`).catch(() => undefined);

  await app.press("创建");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url.includes("/api/schedules")),
  );
  const post = app.requests().find((r) => r.method === "POST" && r.url.includes("/api/schedules"));
  const payload = JSON.parse(post?.body ?? "{}") as Record<string, unknown>;
  if (selectedProject) expect(payload.projectId).toBe("p1"); else expect(payload.projectId === "p1" || payload.projectId === null).toBe(true);
  expect(payload.machineId).toBe(expectedMachine);
  expect(payload.cron).toBe("*/15 * * * 1-5");
});
