import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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

const NETWORK = {
  "GET *api/bootstrap": { status: 200, body: BOOT },
  "GET *conversations/*": { status: 200, body: { messages: [] } },
  "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
  "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
};

const graphicsCard = (there: boolean) => ({ "cairn/native": { "Graphics.hasCard": there } });

for (const os of ["windows", "linux"] as const) {
  test(`${os} popovers open inside the window as glass without a separate popup window`, async () => {
    const app = await open("../../App.tsx", {
      platform: os,
      width: 1120,
      height: 760,
      colorScheme: "dark",
      storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
      network: NETWORK,
    });
    await app.waitFor("model-picker-trigger");
    await app.press("model-picker-trigger");
    await app.waitFor("model-picker-browser");
    expect(app.windowIds().filter((id) => id.startsWith("popover-"))).toEqual([]);
    expect(app.count("floating-window-frame")).toBe(0);
    const box = app.layout("model-picker-browser");
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(200);
    expect(box!.height).toBeGreaterThan(100);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("model-picker-browser"));
    expect(app.shows("model-picker-browser")).toBe(false);
  });
}

test("windows with hardware GPU renders menu glass shader with one-frame open and close", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1120,
    height: 760,
    colorScheme: "dark",
    clock: {},
    modules: graphicsCard(true),
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: NETWORK,
  });
  await app.waitFor("model-picker-trigger");
  const before = app.count("glass-fill-shader");
  app.clock!.pause();
  await app.press("model-picker-trigger");
  await app.clock!.runFor(20);
  await app.waitFor("model-picker-browser");
  expect(app.viewStyle("model-picker-browser")?.effectiveOpacity).toBe(1);
  expect(app.count("glass-fill-shader")).toBeGreaterThan(before);
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("model-picker-browser")).toBe(false);
});

test("windows without hardware GPU falls back to frosted blur with zero shaders and one-frame open and close", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1120,
    height: 760,
    colorScheme: "light",
    clock: {},
    modules: graphicsCard(false),
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: NETWORK,
  });
  await app.waitFor("model-picker-trigger");
  app.clock!.pause();
  await app.press("model-picker-trigger");
  await app.clock!.runFor(20);
  await app.waitFor("model-picker-browser");
  expect(app.viewStyle("model-picker-browser")?.effectiveOpacity).toBe(1);
  expect(app.count("glass-fill-shader")).toBe(0);
  expect(app.count("glass-fill-frosted")).toBeGreaterThan(0);
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("model-picker-browser")).toBe(false);
});

test("windows popover closes on outside press and reopens on trigger press", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: NETWORK,
  });
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  await app.press("popover-outside", { position: { x: 60, y: 500 } });
  await app.waitUntil(() => !app.shows("model-picker-browser"));
  expect(app.shows("model-picker-browser")).toBe(false);
  await app.wait(150);
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  expect(app.shows("model-picker-browser")).toBe(true);
});

test("macos popovers keep their native floating window", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "dark",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: NETWORK,
  });
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  expect(app.count("floating-window-frame")).toBe(1);
  expect(app.count("glass-fill-shader")).toBe(0);
  expect(app.count("glass-fill-frosted")).toBe(0);
  expect(app.viewStyle("floating-window-frame")?.cornerRadii).toEqual([20, 20, 20, 20]);
});
