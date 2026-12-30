import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { colorSchemeTheme } from "../../src/lib/color-schemes";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

test("windows sign-in form defaults device name to Cairn Windows", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: { os: { homedir: () => "/nobody" } },
    network: {
      "GET *api/bootstrap": { status: 401, body: { error: "Unauthorized" } },
    },
  });
  await app.waitFor("pairing-device-input");
  expect(app.value("pairing-device-input")).toBe("Cairn Windows");
});

test("windows sidebar toggle sits at the left edge without macOS traffic-light padding", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("sidebar-collapse-btn");
  const bounds = app.layout("sidebar-collapse-btn")!;
  expect(bounds.x).toBeLessThanOrEqual(20);
});

test("windows theme sets Microsoft YaHei UI as a single font-sans family while macOS leaves default", async () => {
  expect(colorSchemeTheme("graphite", "windows").cssVars.theme?.["font-sans"]).toBe("Microsoft YaHei UI");
  expect(colorSchemeTheme("ocean", "windows").cssVars.theme?.["font-sans"]).toBe("Microsoft YaHei UI");
  expect(colorSchemeTheme("graphite", "macos").cssVars.theme?.["font-sans"]).toBeUndefined();
});

for (const [os, zoom, help] of [
  ["windows", "Ctrl++ / Ctrl+− / Ctrl+0", "Ctrl+/"],
  ["macos", "⌘+ / ⌘− / ⌘0", "⌘/"],
] as const) {
  test(`shortcuts written in a sentence use the names of the keys on ${os}`, async () => {
    const app = await open("../../App.tsx", {
      platform: os,
      width: 1280,
      height: 820,
      storage: {
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      },
      network: {
        "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
        "GET *api/conversations/*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      },
    });
    await app.waitFor("sidebar-collapse-btn");
    await app.keyboard.press("mod+/");
    await app.waitFor("shortcuts-sheet-close");
    expect(app.shows(`按 ${help} 随时打开`)).toBe(true);
    await app.press("shortcuts-sheet-close");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-nav-general");
    await app.press("settings-nav-general");
    await app.waitFor("open-shortcuts-btn");
    expect(app.shows(zoom)).toBe(true);
    expect(app.shows(help)).toBe(true);
  });
}

test("windows main window and SettingsWindow adapt cleanly at narrow size and 1.2x zoom", async () => {
  const app = await open("../../App.tsx", {
    platform: "windows",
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
  await app.screenshot("dist/nsh-screenshots/01-windows-narrow-main-zoom.png").catch(() => undefined);

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  const zoomSurface = app.layout("settings-zoom-surface")!;
  const settingsWindow = app.layout("settings-window")!;
  const settingsPage = app.layout("settings-page")!;
  expect(zoomSurface.width).toBeGreaterThan(0);
  expect(settingsWindow.width).toBeGreaterThan(0);
  expect(settingsPage.width).toBeGreaterThan(120);
  expect(settingsPage.x + settingsPage.width).toBeLessThanOrEqual(settingsWindow.x + settingsWindow.width + 2);
  await app.screenshot("dist/nsh-screenshots/02-windows-narrow-settings-zoom.png").catch(() => undefined);
});
