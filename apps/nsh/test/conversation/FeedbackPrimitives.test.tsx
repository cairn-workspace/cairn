import { expect, test } from "nsh/test";
import * as feedback from "../../src/ui/feedback";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

function emptyBootstrap() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
    modelSources: { sources: [] },
  };
}

test("feedback exports predictable primitives and hides raw InlineError and LoadErrorState", () => {
  expect(typeof feedback.InlineErrorSlot).toBe("function");
  expect(typeof feedback.InlineActionFeedback).toBe("function");
  expect(typeof feedback.EmptyLine).toBe("function");
  expect("InlineError" in feedback).toBe(false);
  expect("LoadErrorState" in feedback).toBe(false);
});

test("Sidebar and ModelsSection render EmptyLine for compact empty states", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: emptyBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("sidebar-empty-projects");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-empty-sources");
});

test("SettingsWindow renders InlineError with retry on section fetch failure", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: emptyBootstrap() },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/secrets*": {
        status: 500,
        body: { error: "Keychain backend temporarily unavailable" },
      },
    },
  });

  await app.waitFor("sidebar-empty-projects");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-secrets");
  await app.waitFor("secrets-load-error");
  await app.waitFor("secrets-load-error-retry");
  const beforeCount = app.requests().filter((r) => r.url.includes("/secrets")).length;
  await app.press("secrets-load-error-retry");
  await app.waitUntil(() => app.requests().filter((r) => r.url.includes("/secrets")).length > beforeCount);
});
