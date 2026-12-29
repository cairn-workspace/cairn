import { expect, test } from "nsh/test";
import {
  buildStdioConnectorBody,
  describeBrowserCapability,
  deviceEntryIconName,
  findConnectedPreset,
  formatStdioArgs,
  getLocalMcpPreset,
  isMobileOrSimulatorMachine,
  LOCAL_MCP_PRESETS,
  localMcpPresetsForOs,
  parseConnectedLocalMcps,
  parseStdioArgs,
} from "../../src/lib/local-capabilities";
import { RIGHT_TAB_LABELS } from "../../src/store/app-store";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("RIGHT_TAB_LABELS.computers is upgraded to 设备", () => {
  expect(RIGHT_TAB_LABELS.computers).toBe("设备");
});

test("LOCAL_MCP_PRESETS defines OS-aware Mobile MCP and macOS-only iPhone Use presets", () => {
  expect(LOCAL_MCP_PRESETS.map((p) => p.id)).toEqual(["mobile-mcp", "iphone-use"]);
  const mobile = getLocalMcpPreset("mobile-mcp");
  expect(mobile.command).toBe("npx");
  expect(mobile.args).toEqual(["-y", "@mobilenext/mobile-mcp@latest"]);
  expect(mobile.docsUrl).toBe("https://github.com/mobile-next/mobile-mcp");

  const iphone = getLocalMcpPreset("iphone-use");
  expect(iphone.command).toBe("~/Applications/iPhoneUse.app/Contents/MacOS/iphone-use-mcp");
  expect(iphone.args).toEqual([]);
  expect(iphone.docsUrl).toBe("https://github.com/leeguooooo/iphone-use");
  expect(iphone.installCommand).toBe("curl -fsSL https://raw.githubusercontent.com/leeguooooo/iphone-use/main/install.sh | sh");
  expect(iphone.description).toContain("USB / Wi-Fi");
  expect(iphone.hint).toContain("XCTest runner");
  expect(iphone.hint).not.toContain("WebDriverAgent");

  const macPresets = localMcpPresetsForOs("macos");
  expect(macPresets.map((p) => p.id)).toEqual(["mobile-mcp", "iphone-use"]);
  expect(macPresets[0]!.description).toContain("iOS / Android");

  const winPresets = localMcpPresetsForOs("windows");
  expect(winPresets.map((p) => p.id)).toEqual(["mobile-mcp"]);
  expect(winPresets[0]!.description).toContain("Android");
  expect(winPresets[0]!.description).not.toContain("iOS");

  const linuxPresets = localMcpPresetsForOs("linux");
  expect(linuxPresets.map((p) => p.id)).toEqual(["mobile-mcp"]);
  expect(linuxPresets[0]!.description).toContain("Android");
  expect(linuxPresets[0]!.description).not.toContain("iOS");
});

test("stdio args parsing, formatting, and payload builder handle spaces and quotes", () => {
  expect(parseStdioArgs("-y @mobilenext/mobile-mcp@latest")).toEqual(["-y", "@mobilenext/mobile-mcp@latest"]);
  expect(parseStdioArgs('--device "iPhone 16 Pro" --port 8100')).toEqual(["--device", "iPhone 16 Pro", "--port", "8100"]);
  expect(formatStdioArgs(["--device", "iPhone 16 Pro", "--port", "8100"])).toBe('--device "iPhone 16 Pro" --port 8100');

  const mobile = getLocalMcpPreset("mobile-mcp");
  expect(
    buildStdioConnectorBody({
      slug: mobile.slug,
      label: "Mobile MCP",
      command: " npx ",
      argsText: "-y @mobilenext/mobile-mcp@latest",
    }),
  ).toEqual({
    slug: "mobile-mcp",
    label: "Mobile MCP",
    command: "npx",
    args: ["-y", "@mobilenext/mobile-mcp@latest"],
  });
});

test("findConnectedPreset matches by slug or command args", () => {
  const mobile = getLocalMcpPreset("mobile-mcp");
  const iphone = getLocalMcpPreset("iphone-use");
  const parsed = parseConnectedLocalMcps([
    { id: "c1", slug: "mobile-mcp", label: "Mobile MCP", transport: "stdio", status: "connected" },
    {
      id: "c2",
      slug: "ios-helper",
      label: "iOS",
      transport: "stdio",
      command: "~/Applications/iPhoneUse.app/Contents/MacOS/iphone-use-mcp",
      args: [],
      status: "connected",
    },
  ]);
  expect(findConnectedPreset(parsed, mobile)?.id).toBe("c1");
  expect(findConnectedPreset(parsed, iphone)?.id).toBe("c2");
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

test("Settings Devices unifies CuaDriver permissions, Browser control, and LocalMcpSheet stdio submit", async () => {
  const posted: Record<string, unknown>[] = [];
  const connectors: Record<string, unknown>[] = [];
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
      "GET *api/teams/team-demo/mcp-connectors": () => ({ status: 200, body: connectors }),
      "POST *api/teams/team-demo/mcp-connectors": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        posted.push(body);
        connectors.push({
          id: `mcp-${connectors.length + 1}`,
          slug: body.slug,
          label: body.label,
          transport: "stdio",
          command: body.command,
          args: body.args,
          status: "connected",
        });
        return { status: 201, body: connectors[connectors.length - 1] };
      },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  expect(app.texts().join(" ")).toContain("设备");
  expect(app.shows("computer-machine-m-self")).toBe(true);
  expect(app.shows("mobile-device-row-m-ios")).toBe(true);
  expect(app.shows("mobile-device-row-m-android")).toBe(true);
  expect(app.shows("device-mark-iphone")).toBe(true);
  expect(app.shows("device-mark-android")).toBe(true);
  expect(app.shows("device-icon-smartphone-m-ios")).toBe(false);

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
  await app.waitFor("local-mcp-setup-mobile-mcp");
  await app.waitFor("local-mcp-setup-iphone-use");
  expect(app.shows("cua-grant-screen")).toBe(true);

  await app.press("local-mcp-setup-mobile-mcp");
  await app.waitFor("local-mcp-sheet");
  expect(app.shows("local-mcp-github-link")).toBe(true);
  await app.press("local-mcp-github-link");
  expect(app.openedUrls()).toEqual([getLocalMcpPreset("mobile-mcp").docsUrl]);

  await app.press("local-mcp-sheet-confirm");
  await app.waitUntil(() => posted.length === 1);
  expect(posted[0]).toEqual({
    kind: "stdio",
    slug: "mobile-mcp",
    label: "Mobile MCP",
    command: "npx",
    args: ["-y", "@mobilenext/mobile-mcp@latest"],
  });
  await app.waitUntil(() => !app.shows("local-mcp-sheet"));
  await app.waitFor("local-mcp-connected-mobile-mcp");
});
