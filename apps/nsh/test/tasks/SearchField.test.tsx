import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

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
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "项目" }],
          todos: [
            {
              id: "t1",
              title: "Review search field unification",
              projectId: "p1",
              section: "working",
              phase: "waiting",
              seqNum: 1,
              lastRunAt: 1000,
            },
          ],
          machines: [
            {
              id: "m1",
              name: "Office Mac mini",
              online: true,
              os: "macos",
              url: "https://mac-mini.tail-demo.example.com",
            },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          providers: {
            providers: [
              {
                id: "prov-openai",
                providerId: "openai",
                label: "OpenAI",
                baseUrl: "https://api.openai.com/v1",
                enabled: true,
                models: [{ id: "gpt-5", name: "GPT-5" }],
              },
              {
                id: "prov-deepseek",
                providerId: "deepseek",
                label: "DeepSeek",
                baseUrl: "https://api.deepseek.com/v1",
                enabled: true,
                models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
              },
              {
                id: "prov-google",
                providerId: "google",
                label: "Google",
                baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                enabled: true,
                models: [{ id: "gemini-helium", name: "Gemini Helium" }],
              },
            ],
          },
        },
      },
      "GET *api/conversations/coord-1/messages*": { status: 200, body: { messages: [] } },
    },
  });

test("composer action menu uses SearchField with clear button and Enter submit", async () => {
  const app = await start();
  await app.waitFor("composer-plus-btn");
  await app.press("composer-plus-btn");
  await app.waitFor("composer-plus-search");
  expect(app.shows("composer-plus-search-clear")).toBe(false);

  await app.type("composer-plus-search", "远程");
  await app.waitFor("composer-plus-search-clear");
  expect(app.shows("composer-action-files")).toBe(false);

  await app.press("composer-plus-search-clear");
  await app.waitFor("composer-action-files");
  expect(app.shows("composer-plus-search-clear")).toBe(false);

  await app.type("composer-plus-search", "远程");
  await app.submit("composer-plus-search");
  await app.waitFor("right-pill-computers");
});

test("model picker uses SearchField with clear button restoring the full model list", async () => {
  const app = await start();
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-search");
  expect(app.shows("model-picker-search-clear")).toBe(false);

  await app.type("model-picker-search", "helium");
  await app.waitFor("model-picker-search-clear");
  expect(app.shows("model-option-gemini-helium")).toBe(true);
  expect(app.shows("model-option-deepseek-v4.1-flash")).toBe(false);

  await app.press("model-picker-search-clear");
  expect(app.shows("model-picker-search-clear")).toBe(false);
  await app.waitFor("model-provider-deepseek");
});

test("provider preset search uses SearchField with clear button restoring presets", async () => {
  const app = await start();
  await app.waitFor("sidebar-usage-btn");
  await app.press("sidebar-usage-btn");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-choice-api");
  await app.press("provider-choice-api");
  await app.waitFor("provider-preset-search");
  expect(app.shows("provider-preset-search-clear")).toBe(false);

  await app.type("provider-preset-search", "deepseek");
  await app.waitFor("provider-preset-search-clear");
  expect(app.shows("provider-preset-deepseek")).toBe(true);
  expect(app.shows("provider-preset-openai")).toBe(false);

  await app.press("provider-preset-search-clear");
  expect(app.shows("provider-preset-search-clear")).toBe(false);
  await app.waitFor("provider-preset-openai");
});
