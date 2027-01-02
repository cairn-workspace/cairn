import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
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
      id: "m-box",
      name: "gcloud-devbox",
      hostname: "devbox",
      kind: "remote",
      online: false,
      capabilities: { osPlatform: "linux" },
    },
  ],
};

test("Settings Devices keeps My Chrome (Browser MCP) in one row with a per-machine submenu", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("own-chrome-section");

  // Collapsed: one row only, no machine rows yet.
  expect(app.shows("own-chrome-m-self")).toBe(false);
  expect(app.shows("own-chrome-m-box")).toBe(false);
  let text = app.texts().join(" ");
  expect(text).toContain("我的 Chrome");
  expect(text).toContain("Browser MCP");
  expect(text).toContain("1 台已连接");
  await app.wait(400);
  await app.screenshot(`${shotDir}/01-own-chrome-collapsed.png`).catch(() => undefined);

  // Submenu: one row per machine.
  await app.press("own-chrome-toggle");
  expect(app.shows("own-chrome-m-self")).toBe(true);
  expect(app.shows("own-chrome-m-box")).toBe(true);
  text = app.texts().join(" ");
  expect(text).toContain("已连接");
  expect(text).toContain("离线");
  expect(text).not.toContain("待检测");
  await app.wait(400);
  await app.screenshot(`${shotDir}/02-own-chrome-submenu.png`).catch(() => undefined);

  // A machine row expands into its own detail with the extension page action.
  await app.press("own-chrome-row-m-box");
  expect(app.shows("own-chrome-detail-m-box")).toBe(true);
  expect(app.shows("own-chrome-store-m-box")).toBe(true);
  text = app.texts().join(" ");
  expect(text).toContain("打开扩展页");
  await app.wait(400);
  await app.screenshot(`${shotDir}/03-own-chrome-detail.png`).catch(() => undefined);
});
