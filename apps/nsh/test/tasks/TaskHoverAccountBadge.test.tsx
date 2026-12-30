import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const NOW = Date.now();

test("task hover card displays execution account identity and plan badge when present", async () => {
  const app = await open("../../App.tsx", {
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
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          machines: [{ id: "m1", name: "mac-mini", online: true }],
          projects: [{ id: "p1", name: "cairn", icon: "rocket", baseBranch: "main" }],
          modelCatalog: [
            {
              key: "antigravity",
              label: "Antigravity",
              runnable: true,
              models: [{ provider: "antigravity", modelId: "gemini-4-neon", label: "Orchestrator (Neon)", runnable: true }],
            },
          ],
          todos: [
            {
              id: "todo-ultra",
              projectId: "p1",
              title: "Refactor execution badge",
              phase: "building",
              section: "working",
              seqNum: 1,
              lastRunAt: NOW - 60_000,
              phaseAt: NOW - 60_000,
              execution: {
                runtime: "antigravity",
                provider: "antigravity",
                modelId: "gemini-4-neon",
                machineId: "m1",
                accountId: "acct-ultra",
                accountLabel: "Work",
                accountIdentity: "alice@example.com",
                accountPlan: "Ultra",
              },
            },
            {
              id: "todo-none",
              projectId: "p1",
              title: "Legacy task without account",
              phase: "building",
              section: "working",
              seqNum: 2,
              lastRunAt: NOW - 120_000,
              phaseAt: NOW - 120_000,
              execution: {
                runtime: "antigravity",
                provider: "antigravity",
                modelId: "gemini-4-neon",
                machineId: "m1",
              },
            },
          ],
        },
      },
      "GET *api/todos/*": { status: 200, body: {} },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("worker-row-todo-ultra");
  await app.hover("worker-row-todo-ultra");
  await app.waitFor("hover-todo");
  await app.waitUntil(() => app.texts().some((line) => line.includes("Work · Ultra")));
  await app.screenshot("dist/nsh-screenshots/01-task-hover-account-badge.png").catch(() => undefined);

  await app.hover("worker-row-todo-none");
  await app.waitUntil(() => !app.texts().some((line) => line.includes("Work · Ultra")));
});
