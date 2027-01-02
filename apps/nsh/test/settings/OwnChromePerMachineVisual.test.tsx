import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("Settings Devices keeps My Chrome (Browser MCP) in one row with live per-machine submenu, pairing code, and recheck action", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  let recheckCalls = 0;
  let linuxStatus: Record<string, unknown> = {
    state: "not-connected",
    layer: "passive",
    daemonRunning: true,
    daemonVersion: "2.5.0",
    reason: "no-extension",
    checkedAt: 1_700_000_000_000,
  };

  const makeBootstrap = () => ({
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
        capabilities: {
          osPlatform: "darwin",
          ownBrowser: true,
          ownBrowserStatus: {
            state: "connected",
            layer: "authoritative",
            daemonRunning: true,
            daemonVersion: "2.5.0",
            browserCount: 1,
            tabCount: 23,
            browserLabel: "Chrome",
            checkedAt: 1_700_000_000_000,
          },
          desktop: { ready: true },
        },
      },
      {
        id: "m-pair",
        name: "iMac",
        hostname: "imac.local",
        kind: "remote",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          ownBrowserStatus: {
            state: "pairing",
            layer: "authoritative",
            daemonRunning: true,
            daemonVersion: "2.5.0",
            pairingCode: "482 910",
            checkedAt: 1_700_000_000_000,
          },
        },
      },
      {
        id: "m-paused",
        name: "Mac mini",
        hostname: "mac-mini.local",
        kind: "remote",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          ownBrowserStatus: {
            state: "paused",
            layer: "authoritative",
            daemonRunning: true,
            daemonVersion: "2.5.0",
            checkedAt: 1_700_000_000_000,
          },
        },
      },
      {
        id: "m-linux",
        name: "office-linux",
        hostname: "office-linux",
        kind: "remote",
        online: true,
        capabilities: {
          osPlatform: "linux",
          ...(linuxStatus.state === "connected" ? { ownBrowser: true } : {}),
          ownBrowserStatus: linuxStatus,
        },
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
  });

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: makeBootstrap() }),
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: [] },
      "POST *api/machines/m-linux/own-browser/check": () => {
        recheckCalls += 1;
        linuxStatus = {
          state: "connected",
          layer: "authoritative",
          daemonRunning: true,
          daemonVersion: "2.5.0",
          browserCount: 1,
          tabCount: 4,
          browserLabel: "Chrome",
          checkedAt: 1_700_000_005_000,
        };
        return { status: 202, body: { ok: true } };
      },
    },
  });

  await app.waitFor("project-open-p1", { timeout: 15000 });
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("own-chrome-section");

  // 1) Collapsed summary row.
  expect(app.shows("own-chrome-m-self")).toBe(false);
  let text = app.texts().join(" ");
  expect(text).toContain("我的 Chrome");
  expect(text).toContain("Browser MCP");
  expect(text).toContain("1 台已连接");
  await app.wait(400);
  await app.screenshot(`${shotDir}/01-own-chrome-collapsed.png`).catch(() => undefined);

  // 2) Expanded submenu with all 5 machine states.
  await app.press("own-chrome-toggle");
  await app.waitFor("own-chrome-m-self");
  expect(app.shows("own-chrome-m-pair")).toBe(true);
  expect(app.shows("own-chrome-m-paused")).toBe(true);
  expect(app.shows("own-chrome-m-linux")).toBe(true);
  expect(app.shows("own-chrome-m-box")).toBe(true);
  text = app.texts().join(" ");
  expect(text).toContain("Chrome（23 个标签页）");
  expect(text).toContain("等待授权");
  expect(text).toContain("482 910");
  expect(text).toContain("已暂停");
  expect(text).toContain("后台服务已运行");
  expect(text).toContain("离线");
  await app.wait(400);
  await app.screenshot(`${shotDir}/02-own-chrome-submenu.png`).catch(() => undefined);

  // 3) Expand pairing row to show pairing code + recheck + store link.
  await app.press("own-chrome-row-m-pair");
  await app.waitFor("own-chrome-detail-m-pair");
  expect(app.shows("own-chrome-pairing-code-m-pair")).toBe(true);
  expect(app.shows("own-chrome-check-m-pair")).toBe(true);
  expect(app.shows("own-chrome-store-m-pair")).toBe(true);
  await app.wait(400);
  await app.screenshot(`${shotDir}/03-own-chrome-pairing-detail.png`).catch(() => undefined);

  // 4) Expand office-linux and click Recheck -> verifies POST and live bootstrap update.
  await app.press("own-chrome-row-m-linux");
  await app.waitFor("own-chrome-check-m-linux");
  await app.press("own-chrome-check-m-linux");
  await app.waitUntil(() => recheckCalls === 1, { timeout: 5000 });
  await app.waitUntil(() => app.texts().join(" ").includes("2 台已连接"), { timeout: 5000 });
  expect(app.texts().join(" ")).toContain("Chrome（4 个标签页）");
  await app.wait(400);
  await app.screenshot(`${shotDir}/04-own-chrome-after-recheck.png`).catch(() => undefined);
});
