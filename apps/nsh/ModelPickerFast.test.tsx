import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const start = (supportsFastMode?: true, thinking: object = { thinkingLevels: ["low", "high"] }) =>
  open("./App.tsx", {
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
          topModels: { models: [{ provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null }], updatedAt: 1 },
          routingSettings: {
            rules: [{ use: "coordinator", provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null, machineId: null, updatedAt: 1 }],
            ruleIssues: [],
          },
          modelSources: {
            sources: [
              {
                provider: "openai",
                providerLabel: "OpenAI",
                runnable: true,
                models: [
                  {
                    id: "gpt-6-sol",
                    name: "GPT-6 Sol",
                    ...thinking,
                    ...(supportsFastMode ? { supportsFastMode, serviceTierDetails: [{ id: "fast", label: "Fast" }] } : {}),
                  },
                ],
              },
            ],
          },
        },
      },
      "PATCH *routing-rules/coordinator": (request) => ({
        status: 200,
        body: { use: "coordinator", machineId: null, updatedAt: 2, ...JSON.parse(String(request.body)) },
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
    },
  });

async function openDefaultPicker(app: Awaited<ReturnType<typeof start>>) {
  await app.waitFor("cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.press("route-model");
  await app.waitFor("effort-rail");
}

test("a server that does not report fast mode gets no Fast control, whatever the model is called", async () => {
  const app = await start();
  await openDefaultPicker(app);
  expect(app.shows("model-picker-fast-toggle")).toBe(false);
});

test("a model the server reports as fast-capable offers Fast, and turning it on marks the trigger", async () => {
  const app = await start(true);
  await openDefaultPicker(app);
  await app.waitFor("model-picker-fast-toggle");
  expect(app.shows("model-fast-indicator")).toBe(false);
  await app.press("model-picker-fast-toggle");
  await app.waitFor("model-fast-indicator");
  const sent = app.requests().filter((r) => r.method === "PATCH").map((r) => JSON.parse(String(r.body)));
  expect(sent.map((body) => body.serviceTier)).toEqual(["fast"]);
  expect(app.texts().join(" ")).not.toMatch(/⚡|#\d{4}/);
});

const effortsOf = async (thinking: object) => {
  const app = await start(undefined, thinking);
  await openDefaultPicker(app);
  return app;
};

test("the level the runtime reports as its default is the one shown, with no extra choice beside it", async () => {
  const app = await effortsOf({ thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" });
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.accessibility("effort-option-medium")?.selected).toBe(true);
});

test("a runtime that names no default omits the fake default stop and trigger label", async () => {
  const app = await effortsOf({ thinkingLevels: ["low", "high"] });
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.shows("effort-option-low")).toBe(true);
  expect(app.shows("effort-option-high")).toBe(true);
  expect(app.accessibility("route-model")?.label ?? "").not.toMatch(/默认|Default/);
});

test("a model without reported levels offers none", async () => {
  const app = await effortsOf({});
  expect(app.shows("effort-fixed")).toBe(true);
  expect(app.shows("effort-option-low")).toBe(false);
});
