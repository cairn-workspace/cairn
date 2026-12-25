import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { cornerOf } from "./src/ui/floating-primitives";
import { open } from "./test/open-app";

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "ian", email: "ian@example.com", locale: "zh" },
  projects: [],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  coordinatorChief: {
    threadId: "c1",
    chief: {
      conversationId: "c1",
      conversationModel: {
        choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
      },
    },
  },
  todos: [],
  machines: [],
  topModels: { models: [], updatedAt: 100 },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: {
    sources: [
      {
        provider: "anthropic",
        providerLabel: "Anthropic",
        runnable: true,
        models: [
          { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] },
        ],
      },
    ],
  },
  providers: { providers: [{ id: "p1", providerId: "anthropic", label: "Anthropic", enabled: true }] },
};

test("model picker floating window clips its root frame to 20pt corners", async () => {
  expect(cornerOf("popover")).toBe(20);
  expect(cornerOf("tooltip")).toBe(14);
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  const frameStyle = app.viewStyle("floating-window-frame");
  expect(frameStyle?.cornerRadii).toEqual([20, 20, 20, 20]);
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot("dist/nsh-screenshots/floating-window-corner-macos.png");
    expect(picture.byteLength).toBeGreaterThan(1024);
  }
});
