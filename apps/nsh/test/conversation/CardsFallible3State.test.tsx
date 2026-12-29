import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("CreateProjectCard and CodeCard show inline error with retry and dismiss on decline failure", async () => {
  let projDeclineAttempts = 0;
  let codeDeclineAttempts = 0;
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
          projects: [{ id: "p1", name: "Cairn", icon: "rocket", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "msg-user-0",
              role: "user",
              createdAt: 1699999999000,
              content: "Create a project and link its code",
            },
            {
              id: "msg-card-1",
              role: "assistant",
              createdAt: 1700000000000,
              content: JSON.stringify({
                kind: "create_project",
                requestId: "req-proj-1",
                proposedName: "DemoRepo",
                description: "Create project for demo",
                status: "waiting",
                askedFor: ["DemoRepo"],
              }),
            },
            {
              id: "msg-card-2",
              role: "assistant",
              createdAt: 1700000001000,
              content: JSON.stringify({
                kind: "request_project_code",
                requestId: "req-code-1",
                projectId: "p1",
                projectName: "Cairn",
                description: "Attach repository to run checks",
                status: "waiting",
                askedFor: ["p1"],
              }),
            },
          ],
        },
      },
      "POST *project-create-requests*": () => {
        projDeclineAttempts += 1;
        if (projDeclineAttempts === 1) return { status: 503, body: { error: "Server busy" } };
        return { status: 200, body: { ok: true } };
      },
      "POST *code-requests*": () => {
        codeDeclineAttempts += 1;
        return { status: 503, body: { error: "Network timeout" } };
      },
    },
  });

  await app.waitFor("id:create-project-card-req-proj-1");
  await app.press("id:create-project-decline");
  await app.waitFor("id:create-project-problem");
  await app.waitFor("id:create-project-problem-retry");
  await app.waitFor("id:create-project-problem-dismiss");
  await app.window("main").screenshot("dist/nsh-screenshots/pr-7613-p5-01-create-project-error.png").catch(() => undefined);
  expect(projDeclineAttempts).toBe(1);

  await app.press("id:create-project-problem-retry");
  await app.waitUntil(() => projDeclineAttempts === 2 && !app.shows("id:create-project-problem"));
  expect(projDeclineAttempts).toBe(2);

  await app.waitFor("id:code-card-req-code-1");
  await app.press("id:code-decline");
  await app.waitFor("id:code-problem");
  await app.waitFor("id:code-problem-retry");
  await app.waitFor("id:code-problem-dismiss");
  await app.window("main").screenshot("dist/nsh-screenshots/pr-7613-p5-02-code-card-error.png").catch(() => undefined);
  await app.press("id:code-problem-dismiss");
  await app.waitUntil(() => !app.shows("id:code-problem"));
  expect(codeDeclineAttempts).toBe(1);
});
