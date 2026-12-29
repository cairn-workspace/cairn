import { expect, open as openRaw, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const BRIDGE = "http://127.0.0.1:4100";
const LOCAL = "http://127.0.0.1:5001";
const FAR = "https://mac-mini.local:8787";
const LAN_MINI = "http://192.168.1.42:8787";

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Alex", displayName: "Alex" },
  projects: [{ id: "p1", name: "Cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

test("Connection & Migration is a primary section unifying remote access, add device, and server switching", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1106,
    height: 760,
    storage: {
      [STORAGE_KEYS.HOSTS]: JSON.stringify([
        { id: "https://cairn.test", name: "Cairn Main", url: "https://cairn.test", token: "t", source: "paired" },
        { id: FAR, name: "Mac mini", url: FAR, token: "far-tok", source: "paired" },
      ]),
    },
    network: {
      "GET *api/bootstrap*": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/remote/routes": { status: 200, body: { routes: [{ label: "Tailscale", url: "https://macbook.tailnet.ts.net:8787" }] } },
      "GET *api/remote/devices": { status: 200, body: [{ id: "d1", name: "iPhone 16", lastSeenAt: Date.now() - 120_000, current: false }] },
      "GET *api/remote/lan/hosts": { status: 200, body: { hosts: [{ instanceId: "mini-1", hostName: "Mac mini LAN", url: LAN_MINI }] } },
      "POST *api/remote/pairing": { status: 200, body: { code: "PAIR-8156", expiresAt: Date.now() + 600_000 } },
    },
  });

  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");

  await app.waitFor("settings-nav-remote");
  await app.press("settings-nav-general");
  expect(app.shows("move-to-server-btn")).toBe(false);
  expect(app.shows("switch-server-btn")).toBe(false);
  expect(app.shows("saved-hosts-list")).toBe(false);

  await app.press("settings-nav-remote");
  await app.waitFor("connection-current-server");
  await app.waitFor("switch-server-btn");
  await app.waitFor("saved-hosts-list");
  await app.waitFor("remote-access-guide-btn");
  await app.waitFor("remote-add-device-btn");

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "";
  if (shotDir) {
    await app.wait(250);
    await app.screenshot(`${shotDir}/01-unified-connection-hub.png`).catch(() => undefined);
  }

  await app.press("remote-add-device-btn");
  await app.waitFor("pairing-sheet");
  await app.waitFor("PAIR-8156");
  if (shotDir) {
    await app.wait(200);
    await app.screenshot(`${shotDir}/02-add-device-pairing-sheet.png`).catch(() => undefined);
  }
  await app.press("pairing-sheet-cancel");

  await app.press("switch-server-btn");
  await app.waitFor("server-sheet");
  await app.waitFor("server-discovery-card");
  await app.waitFor("server-pick-0");
  await app.press("server-pick-0");
  expect(app.value("pairing-url-input")).toBe(FAR);
  await app.press("server-pick-1");
  expect(app.value("pairing-url-input")).toBe(LAN_MINI);
  if (shotDir) {
    await app.wait(200);
    await app.screenshot(`${shotDir}/03-switch-server-with-discovery.png`).catch(() => undefined);
  }
});

test("Local computer migration wizard embeds target-server discovery inside Connection & Migration", async () => {
  const app = await openRaw("./App.tsx", {
    platform: "macos",
    width: 1106,
    height: 760,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ source: "this-computer" }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "key" }),
        "LocalHost.stop": async () => undefined,
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: { status: 200, body: { origin: LOCAL, serverRunning: true, lastBootError: null } },
      [`GET ${BRIDGE}/host/discover-lan*`]: { status: 200, body: { hosts: [{ instanceId: "mini-1", hostName: "Mac mini LAN", url: LAN_MINI }] } },
      [`GET ${LOCAL}/api/bootstrap*`]: { status: 200, body: BOOTSTRAP },
      [`GET ${LOCAL}/api/conversations/*`]: { status: 200, body: { messages: [] } },
      [`GET ${LOCAL}/api/oar/sessions*`]: { status: 200, body: { sessions: [] } },
      [`GET ${LOCAL}/api/remote/routes`]: { status: 200, body: { routes: [] } },
      [`GET ${LOCAL}/api/remote/devices`]: { status: 200, body: [] },
      [`GET ${LOCAL}/api/remote/lan/hosts`]: { status: 200, body: { hosts: [{ instanceId: "mini-1", hostName: "Mac mini LAN", url: LAN_MINI }] } },
    },
  });

  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-remote");
  await app.press("settings-nav-general");
  expect(app.shows("move-to-server-btn")).toBe(false);

  await app.press("settings-nav-remote");
  await app.waitFor("move-to-server-btn");
  await app.press("move-to-server-btn");
  await app.waitFor("server-sheet");
  await app.waitFor("server-discovery-card");
  await app.waitFor("server-pick-0");
  await app.press("server-pick-0");
  expect(app.value("pairing-url-input")).toBe(LAN_MINI);

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "";
  if (shotDir) {
    await app.wait(200);
    await app.screenshot(`${shotDir}/04-migrate-server-local-discovery.png`).catch(() => undefined);
  }
});
