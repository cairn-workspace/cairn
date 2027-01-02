import { expect, test } from "nsh/test";
import {
  describeBrowserCapability,
  deviceEntryIconName,
  isMobileOrSimulatorMachine,
} from "../../src/lib/local-capabilities";
import { RIGHT_TAB_LABELS } from "../../src/store/app-store";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("RIGHT_TAB_LABELS.computers is upgraded to 设备", () => {
  expect(RIGHT_TAB_LABELS.computers).toBe("设备");
});

test("deviceEntryIconName distinguishes desktop machines from mobile and simulator entries", () => {
  expect(isMobileOrSimulatorMachine({ name: "MacBook Pro", capabilities: { osPlatform: "darwin" } })).toBe(false);
  expect(deviceEntryIconName({ name: "MacBook Pro", capabilities: { osPlatform: "darwin" } })).toBe("monitor");
  expect(isMobileOrSimulatorMachine({ name: "iPhone 16 Simulator", capabilities: { osPlatform: "ios" } })).toBe(true);
  expect(deviceEntryIconName({ name: "iPhone 16 Simulator", capabilities: { osPlatform: "ios" } })).toBe("smartphone");
  expect(deviceEntryIconName({ name: "Pixel 9", kind: "android" })).toBe("smartphone");
});

test("describeBrowserCapability reflects ownBrowser readiness and active app browsers", () => {
  const ready = describeBrowserCapability({
    machines: [
      { id: "m1", name: "MacBook Pro", online: true, capabilities: { osPlatform: "darwin", ownBrowser: true } },
    ],
    computers: [
      { id: "b1", kind: "browser", state: "running" } as never,
    ],
    selfMachineId: "m1",
  });
  expect(ready.ownChromeReady).toBe(true);
  expect(ready.activeAppBrowsers).toBe(1);

  const pending = describeBrowserCapability({
    machines: [
      { id: "m1", name: "MacBook Pro", online: true, capabilities: { osPlatform: "darwin" } },
    ],
    computers: [],
    selfMachineId: "m1",
  });
  expect(pending.ownChromeReady).toBe(false);
  expect(pending.activeAppBrowsers).toBe(0);
});

test("Settings Devices shows CuaDriver permissions and Browser control, and no phone control", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    modules: {
      process: {
        run: () => ({ code: 0, stdout: JSON.stringify({ accessibility: true, screen_recording: false }), stderr: "" }),
      },
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m-self",
              name: "MacBook Pro",
              hostname: "alex-macbook.local",
              kind: "local",
              online: true,
              capabilities: { osPlatform: "darwin", ownBrowser: true, desktop: { ready: true } },
            },
            {
              id: "m-ios",
              name: "iPhone 16 Simulator",
              kind: "simulator",
              online: true,
              capabilities: { osPlatform: "ios" },
            },
            {
              id: "m-android",
              name: "Pixel 9 Emulator",
              kind: "emulator",
              online: true,
              capabilities: { osPlatform: "android" },
            },
          ],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  expect(app.texts().join(" ")).toContain("设备");
  expect(app.shows("computer-machine-m-self")).toBe(true);

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  expect(app.texts().join(" ")).toContain("设备");
  await app.type("settings-global-search", "执行机");
  expect(app.shows("settings-nav-machines")).toBe(true);
  await app.type("settings-global-search", "");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("cua-permissions-card");
  await app.waitFor("browser-control-section");
  expect(app.texts().join(" ")).not.toContain("应用浏览器");
  expect(app.texts().join(" ")).toContain("Browser MCP");
  expect(app.shows("cua-grant-screen")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("Mobile MCP");
  expect(app.texts().join(" ")).not.toContain("iPhone Use");
});


test("Browser MCP summary row opens per-machine submenu with pairing code and Recheck", async () => {
  let recheckCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [
            {
              id: "m-pair",
              name: "Mac mini",
              hostname: "mac-mini.local",
              kind: "local",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                ownBrowserStatus: { state: "pairing", pairingCode: "482 913" },
              },
            },
          ],
        },
      },
      "POST *api/machines/m-pair/own-browser/check": () => {
        recheckCalls += 1;
        return { status: 202, body: { ok: true } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-pair" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("browser-mcp-summary-row");
  await app.screenshot("dist/nsh-screenshots/own-browser-summary.png").catch(() => {});
  await app.press("browser-mcp-summary-row");
  await app.waitFor("browser-mcp-submenu");
  await app.waitFor("browser-mcp-pairing-code");
  await app.screenshot("dist/nsh-screenshots/own-browser-submenu-pairing.png").catch(() => {});
  expect(app.texts().join(" ")).toContain("482 913");
  await app.press("browser-mcp-recheck-btn");
  expect(recheckCalls).toBe(1);
});
