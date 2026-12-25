import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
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

const NETWORK = {
  "GET *api/bootstrap": { status: 200, body: BOOT },
  "GET *conversations/*": { status: 200, body: { messages: [] } },
  "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
  "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
};

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {}
}

for (const os of ["windows", "linux"] as const) {
  test(`${os} popovers open inside the window as a glass overlay without a separate popup window`, async () => {
    const app = await open("./App.tsx", {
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
    await maybeShoot(app, `popover-glass-${os}-dark`);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("model-picker-browser"));
    expect(app.shows("model-picker-browser")).toBe(false);
  });
}

test("windows popover closes on outside press and reopens on trigger press", async () => {
  const app = await open("./App.tsx", {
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
  await maybeShoot(app, "popover-glass-windows-light");
  await app.press("sidebar-collapse-btn");
  await app.waitUntil(() => !app.shows("model-picker-browser"));
  expect(app.shows("model-picker-browser")).toBe(false);
  await app.wait(150);
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  expect(app.shows("model-picker-browser")).toBe(true);
});

test("macos popovers keep their native floating window", async () => {
  const app = await open("./App.tsx", {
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
  expect(app.viewStyle("floating-window-frame")?.cornerRadii).toEqual([20, 20, 20, 20]);
  await maybeShoot(app, "popover-glass-macos-dark");
});
