import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = "dist/nsh-screenshots";

const start = () =>
  open("../../App.tsx", {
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
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          topModels: {
            models: [{ provider: "codebuddy", modelId: "hy4.4-flash", thinkingLevel: null }],
            updatedAt: 1,
          },
          routingSettings: {
            rules: [
              {
                use: "coordinator",
                provider: "codebuddy",
                modelId: "hy4.4-flash",
                thinkingLevel: null,
                machineId: null,
                updatedAt: 1,
              },
            ],
            ruleIssues: [],
          },
          modelSources: {
            sources: [
              {
                provider: "codebuddy",
                providerLabel: "CodeBuddy",
                runnable: true,
                models: [
                  { id: "hy4.4-flash-free", name: "HY4.4 Flash" },
                  { id: "hy4.4-flash", name: "HY4.4 Flash", free: true },
                  { id: "hy4std", name: "Hy4" },
                ],
              },
            ],
          },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
    },
  });

test("surfaces Free badge for HY4.4 Flash suffix and metadata-flagged models in picker and settings", async () => {
  const app = await start();
  await app.waitFor("cairn");

  await app.press("model-picker-trigger");
  await app.waitFor("model-option-hy4.4-flash-free");
  expect(app.shows("model-free-badge-hy4.4-flash-free")).toBe(true);
  expect(app.shows("model-free-badge-hy4.4-flash")).toBe(true);
  expect(app.shows("model-free-badge-hy4std")).toBe(false);
  await app.screenshot(`${SHOT_DIR}/01-model-picker-free-badge.png`).catch(() => undefined);

  await app.keyboard.press("Escape");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.waitFor("source-codebuddy");
  await app.press("source-codebuddy");
  await app.waitFor("model-free-badge-hy4.4-flash-free");
  expect(app.shows("model-free-badge-hy4.4-flash-free")).toBe(true);
  expect(app.shows("model-free-badge-hy4.4-flash")).toBe(true);
  expect(app.shows("model-free-badge-hy4std")).toBe(false);
  await app.screenshot(`${SHOT_DIR}/02-settings-models-free-badge.png`).catch(() => undefined);
});
