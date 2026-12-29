import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.length).toBeGreaterThan(2000);
  } catch (err) {
    if (!/headless|needs a real platform|--target|No such file|ENOENT/i.test(String(err))) throw err;
  }
}

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
  todos: [],
  machines: [],
};

test("main window and SettingsWindow adapt cleanly at narrow size and 1.2x zoom", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 720,
    height: 520,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.ZOOM]: "1.2",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("workspace-root");
  const root = app.layout("workspace-root")!;
  expect(root.width).toBeGreaterThan(0);
  expect(root.height).toBeGreaterThan(0);
  await maybeShoot(app, "pr7703-main-narrow-zoom");

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  const zoomSurface = app.layout("settings-zoom-surface") ?? app.layout("settings-page")!;
  const settingsWindow = app.layout("settings-window") ?? app.layout("settings-page")!;
  const settingsPage = app.layout("settings-page")!;
  expect(zoomSurface.width).toBeGreaterThan(0);
  expect(settingsWindow.width).toBeGreaterThan(0);
  expect(settingsPage.width).toBeGreaterThan(120);
  expect(settingsPage.x + settingsPage.width).toBeLessThanOrEqual(settingsWindow.x + settingsWindow.width + 2);
  await maybeShoot(app.window("settings"), "pr7703-settings-narrow-zoom");

  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  const modelsCardNarrow = app.layout("models-split-card")!;
  const pageNarrow = app.layout("settings-page")!;
  expect(modelsCardNarrow.width).toBeGreaterThan(120);
  expect(modelsCardNarrow.x + modelsCardNarrow.width).toBeLessThanOrEqual(pageNarrow.x + pageNarrow.width + 2);
  await maybeShoot(app.window("settings"), "pr7735-models-narrow-zoom");

  await app.keyboard.press("mod+0");
  await app.waitUntil(() => {
    const afterReset = app.layout("models-split-card");
    return Boolean(afterReset && afterReset.width >= modelsCardNarrow.width);
  });
  const modelsCardReset = app.layout("models-split-card")!;
  const pageReset = app.layout("settings-page")!;
  expect(modelsCardReset.width).toBeGreaterThanOrEqual(modelsCardNarrow.width);
  expect(modelsCardReset.x + modelsCardReset.width).toBeLessThanOrEqual(pageReset.x + pageReset.width + 2);
  await maybeShoot(app.window("settings"), "pr7735-models-reset-zoom");

  await app.keyboard.press("mod+=");
  await app.keyboard.press("mod+=");
  await app.waitUntil(() => {
    const zoomedCard = app.layout("models-split-card");
    return Boolean(zoomedCard && zoomedCard.width > 120);
  });
  const modelsCardZoomed = app.layout("models-split-card")!;
  const pageZoomed = app.layout("settings-page")!;
  expect(modelsCardZoomed.x + modelsCardZoomed.width).toBeLessThanOrEqual(pageZoomed.x + pageZoomed.width + 2);
});

test("dark mode SettingsWindow and ModelsSection reflow cleanly across zoom transitions", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 720,
    height: 520,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "dark",
      [STORAGE_KEYS.ZOOM]: "1.2",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("workspace-root");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  const modelsCardNarrow = app.layout("models-split-card")!;
  const pageNarrow = app.layout("settings-page")!;
  expect(modelsCardNarrow.width).toBeGreaterThan(120);
  expect(modelsCardNarrow.x + modelsCardNarrow.width).toBeLessThanOrEqual(pageNarrow.x + pageNarrow.width + 2);
  await maybeShoot(app.window("settings"), "pr7735-models-narrow-zoom-dark");

  await app.keyboard.press("mod+0");
  await app.waitUntil(() => {
    const afterReset = app.layout("models-split-card");
    return Boolean(afterReset && afterReset.width >= modelsCardNarrow.width);
  });
  await app.keyboard.press("mod+=");
  await app.waitUntil(() => {
    const zoomedCard = app.layout("models-split-card");
    return Boolean(zoomedCard && zoomedCard.width > 120);
  });
  const modelsCardZoomed = app.layout("models-split-card")!;
  const pageZoomed = app.layout("settings-page")!;
  expect(modelsCardZoomed.x + modelsCardZoomed.width).toBeLessThanOrEqual(pageZoomed.x + pageZoomed.width + 2);
});
