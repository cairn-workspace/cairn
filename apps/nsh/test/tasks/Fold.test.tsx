import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const TASK = { id: "t1", title: "Fix the launch checklist", projectId: "p1", phase: "running", section: "in_progress" };

test("a fold arrow is one picture that turns, wherever something folds", async () => {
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
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "orbit", icon: "rocket", color: "teal" }],
          todos: [TASK],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("text:项目");
  expect(app.count("id:fold-chevron")).toBe(1);
  await app.hover("id:project-fold-p1");
  await app.waitUntil(() => app.count("id:fold-chevron") === 2);
  await app.press("id:project-fold-p1");
  expect(app.count("id:fold-chevron")).toBe(2);
});
