import { expect, test } from "nsh/test";
import { REQUEST_SECRET_TOOL } from "../../../../packages/shared/src/protocol/secret-request";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";

test("SecretCard shows inline error with retry and dismiss on decline failure", async () => {
  let declineAttempts = 0;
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
              content: "Configure API key",
            },
            {
              id: "msg-secret-1",
              role: "assistant",
              createdAt: 1700000000000,
              content: JSON.stringify({
                kind: REQUEST_SECRET_TOOL,
                requestId: "req-sec-1",
                status: "waiting",
                name: "OPENAI_API_KEY",
                label: "OpenAI API Key",
                projectId: "p1",
                description: "Provide API key to continue",
                askedFor: ["OPENAI_API_KEY"],
              }),
            },
          ],
        },
      },
      "POST *secret-requests*": () => {
        declineAttempts += 1;
        if (declineAttempts === 1) {
          return { status: 503, body: { error: "secret store unavailable" } };
        }
        return { status: 200, body: { outcome: "declined" } };
      },
    },
  });

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  await app.waitFor("id:secret-card-req-sec-1");
  expect(app.layout("secret-error-slot")?.height ?? 0).toBe(0);
  const layoutOpts = {
    siblingTestIds: ["secret-note"],
    actionButtonTestIds: ["secret-decline", "secret-save"],
  };
  const idleSnap = captureLayoutSnapshot(app, layoutOpts);
  await pause(2000);
  await app.press("id:secret-decline");
  await app.waitFor("id:secret-error");
  assertZeroLayoutShift(idleSnap, captureLayoutSnapshot(app, layoutOpts), 1);
  await app.waitFor("id:secret-error-retry");
  await app.waitFor("id:secret-error-dismiss");
  await app.window("main").screenshot("dist/nsh-screenshots/pr-7613-p6-01-secret-card-error.png").catch(() => undefined);
  expect(declineAttempts).toBe(1);
  await pause(2500);

  await app.press("id:secret-error-retry");
  await app.waitUntil(() => declineAttempts === 2 && !app.shows("id:secret-error"));
  expect(declineAttempts).toBe(2);
  await pause(2000);
});
