import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const model = (id: string, name: string, thinkingLevels = ["low", "medium", "high", "xhigh"]) => ({ id, name, thinkingLevels, thinkingDefault: thinkingLevels[0] });
const start = (width: number) =>
  open("../../App.tsx", { platform: "macos", colorScheme: "light", width, height: 760, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network: {
    "GET *api/bootstrap": { status: 200, body: { teamId: "t", user: { id: "u1", name: "Alex Chen", locale: "zh" }, projects: [{ id: "p1", name: "cairn" }], todos: [], machines: [],
      chiefThreads: [{ id: "c1", projectId: null, title: "Main" }], coordinatorChief: { threadId: "c1", chief: { conversationModel: { provider: "openai", modelId: "gpt-6-sol", thinkingLevel: "low" } } },
      topModels: { models: [{ provider: "openai", modelId: "gpt-6-sol", thinkingLevel: "low" }, { provider: "openai", modelId: "gpt-6-luna", thinkingLevel: "low" }], updatedAt: 1 },
      routingSettings: { rules: [{ use: "coordinator", provider: "openai", modelId: "gpt-6-sol", thinkingLevel: "low", machineId: null, updatedAt: 1 }], ruleIssues: [] },
      modelSources: { sources: [{ provider: "openai", providerLabel: "OpenAI", runnable: true, models: [model("gpt-6-sol", "GPT-6 Sol"), model("gpt-6-luna", "GPT-6 Luna"), model("gpt-6-plain", "GPT-6 Plain", [])] }] } } },
    "PUT *": (r: any) => ({ status: 200, body: { ok: true, ...JSON.parse(String(r.body ?? "{}")) } }),
    "PATCH *": (r: any) => ({ status: 200, body: { ok: true, updatedAt: 2, ...JSON.parse(String(r.body ?? "{}")) } }),
    "GET *api/conversations/*": { status: 200, body: { messages: [{ id: "m1", role: "user", content: "看看输入框", createdAt: 1 }, { id: "m2", role: "assistant", content: "好的。".repeat(200), createdAt: 2 }] } },
  } as never });

test("choosing another model leaves the picker open on its efforts; the chosen model again, or one without efforts, closes it", async () => {
  const app = await start(1100);
  await app.press("model-picker-trigger");
  await app.waitFor("effort-rail");
  await app.press("model-option-gpt-6-luna");
  await app.waitFor("effort-rail");
  await app.press("effort-option-high");
  expect(app.texts("model-picker-trigger").join(" ")).toContain("GPT-6 Luna");
  expect(app.texts("model-picker-trigger").join(" ")).toContain("High");
  await app.press("model-option-gpt-6-luna");
  expect(app.shows("effort-rail")).toBe(false);
  await app.press("model-picker-trigger");
  await app.press("model-option-gpt-6-plain");
  expect(app.shows("model-option-gpt-6-plain")).toBe(false);
  expect(app.texts("model-picker-trigger").join(" ")).toContain("GPT-6 Plain");
});

test("the composer keeps its height whichever effort is chosen", async () => {
  const app = await start(850);
  await app.waitFor("model-picker-trigger");
  const height = app.layout("composer-bar")!.height;
  await app.press("model-picker-trigger");
  for (const effort of ["medium", "high", "xhigh", "low"]) {
    await app.press(`effort-option-${effort}`);
    expect(app.layout("composer-bar")!.height).toBe(height);
  }
});
