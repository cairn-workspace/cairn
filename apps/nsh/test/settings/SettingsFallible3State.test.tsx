import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

test("VoiceSection shows inline error with retry on install failure and dismiss on delete failure", async () => {
  let postAttempts = 0;
  let deleteAttempts = 0;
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
          machines: [
            {
              id: "m1",
              name: "Studio-Mac",
              kind: "local",
              online: true,
              capabilities: {
                computerName: "Studio-Mac",
                transcribe: {
                  supported: true,
                  available: true,
                  models: [
                    { id: "qwen3-asr-0.6b", label: "Qwen3-ASR", sizeBytes: 645356192, languages: 30, vocabulary: true, state: "ready" },
                    { id: "sense-voice-small", label: "SenseVoice", sizeBytes: 252684608, languages: 5, vocabulary: false, state: "absent" },
                  ],
                },
              },
            },
          ],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "POST *api/machines/m1/speech-models/*": () => {
        postAttempts += 1;
        if (postAttempts === 1) return { status: 503, body: { error: "Runner offline" } };
        return { status: 202, body: { ok: true } };
      },
      "DELETE *api/machines/m1/speech-models/*": () => {
        deleteAttempts += 1;
        return { status: 503, body: { error: "Model busy" } };
      },
    },
  });

  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-advanced");
  await app.press("id:settings-nav-advanced");
  await app.waitFor("id:settings-nav-voice");
  await app.press("id:settings-nav-voice");
  await app.waitFor("id:voice-settings-section");

  await app.press("id:voice-model-install-sense-voice-small");
  await app.waitFor("id:voice-model-error-sense-voice-small");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7613-p4-01-voice-error.png").catch(() => undefined);
  await app.press("id:voice-model-error-sense-voice-small-retry");
  await app.waitUntil(() => postAttempts === 2 && !app.shows("id:voice-model-error-sense-voice-small"));
  expect(postAttempts).toBe(2);

  await app.press("id:voice-model-remove-qwen3-asr-0.6b");
  await app.waitFor("id:voice-model-error-qwen3-asr-0.6b");
  await app.press("id:voice-model-error-qwen3-asr-0.6b-dismiss");
  await app.waitUntil(() => !app.shows("id:voice-model-error-qwen3-asr-0.6b"));
  expect(deleteAttempts).toBe(1);
});

test("FavoriteModelsGroup and FavoriteStar surface inline error with retry on failure", async () => {
  let putAttempts = 0;
  let models = [
    {
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "high",
      roleNote: "Architecture",
    },
  ];
  let updatedAt = 100;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
          topModels: { models, updatedAt },
          routingSettings: { rules: [], ruleIssues: [] },
          modelSources: {
            sources: [
              {
                provider: "anthropic",
                providerLabel: "Anthropic",
                runnable: true,
                models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] }],
              },
            ],
          },
        },
      }),
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/usage/daily*": { status: 200, body: { days: [], machines: [] } },
      "PUT *api/teams/team-demo/top-models": (req) => {
        putAttempts += 1;
        if (putAttempts === 1 || putAttempts === 3) {
          return { status: 503, body: { error: "Save failed" } };
        }
        const parsed = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as { models?: typeof models };
        if (parsed.models) models = parsed.models;
        updatedAt += 1;
        return { status: 200, body: { models, updatedAt } };
      },
    },
  });

  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-models");
  await app.press("id:settings-nav-models");
  await app.waitFor("id:favorite-models-group");

  await app.press("id:favorite-model-note-claude-sonnet-4-6");
  await app.waitFor("id:favorite-role-editor-claude-sonnet-4-6");
  await app.type("id:favorite-role-note-input-claude-sonnet-4-6", " + review");
  await app.press("id:favorite-role-save-claude-sonnet-4-6");
  await app.waitFor("toast-banner");
  expect(app.count("id:favorite-role-error-claude-sonnet-4-6")).toBe(0);
  await app.press("id:favorite-role-save-claude-sonnet-4-6");
  await app.waitFor("id:favorite-role-saved-claude-sonnet-4-6");
  expect(putAttempts).toBe(2);

  await app.press("id:favorite-group-star-claude-sonnet-4-6");
  await app.waitFor("toast-banner");
  expect(app.count("id:favorite-star-error-claude-sonnet-4-6")).toBe(0);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7613-p4-02-favorites-error.png").catch(() => undefined);
  await app.press("id:favorite-group-star-claude-sonnet-4-6");
  await app.waitUntil(() => putAttempts === 4);
  expect(putAttempts).toBe(4);
});
