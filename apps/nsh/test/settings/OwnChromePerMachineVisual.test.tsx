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

test("Settings Devices lists My Chrome once, with one row per machine", async () => {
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
  expect(app.shows("own-chrome-m-self")).toBe(true);
  expect(app.shows("own-chrome-m-box")).toBe(true);

  const text = app.texts().join(" ");
  expect(text).not.toContain("Browser MCP");
  expect(text).not.toContain("安装扩展");
  expect(text).toContain("我的 Chrome");
  expect(text).toContain("已连接");
  expect(text).toContain("离线");

  await app.wait(600);
  await app.screenshot(`${shotDir}/01-own-chrome-per-machine-light.png`).catch(() => undefined);
});
