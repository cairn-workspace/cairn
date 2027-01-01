import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("main page renders visible left and right pane divider lines", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("sidebar-divider", { timeout: 8000 });
  const left = app.layout("sidebar-divider");
  expect(left).toBeTruthy();
  expect(left!.width).toBeGreaterThanOrEqual(1);
  await app.press("right-toggle-btn");
  await app.waitFor("right-panel-divider", { timeout: 5000 });
  const right = app.layout("right-panel-divider");
  expect(right).toBeTruthy();
  expect(right!.width).toBeGreaterThanOrEqual(1);
  await app.screenshot("dist/nsh-screenshots/jan1-07-pane-dividers.png").catch(() => undefined);
});
